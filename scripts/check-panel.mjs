#!/usr/bin/env node
// Regression checks for panel/index.html and the listing images. Needs Node 18+ and Chrome/Chromium
// (set CHROME to its path if it is not found). Run from the repo root: node scripts/check-panel.mjs
//
// It checks: the inline script parses; every tab, account scene (both, OpenRouter only, DeepSeek only, setup)
// and state (loading, empty, error, stale) renders its expected text; no NaN / Infinity / undefined leaks into
// the visible text; hostile model and key names are escaped (HTML injection); click-through and keyboard
// behaviours (tabs, the ⋯ menu, Settings, forms); nothing is wider than the panel at 220, 320 and 480px; and
// the listing images meet Orca's size limits, are the three expected views, and are all used.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const panelPath = join(root, 'panel/index.html')
const html = readFileSync(panelPath, 'utf8')
const tmp = mkdtempSync(join(tmpdir(), 'orpanel-'))
let failures = 0
const pass = (m) => console.log(`  ok   ${m}`)
const fail = (m) => {
  failures++
  console.log(`  FAIL ${m}`)
}
const section = (m) => console.log(`\n${m}`)

// ---- Agent roster: mirror of the panel registry (panel/index.html AGENTS, ~686) and its mock specs (~3132) ----
// kind mirrors the panel's `mode`: priced = tokens at API list prices (≈), reported = cost the agent recorded,
// tokens-only = no public price, tokens shown and no dollars added. limits: the agent reports plan windows in
// the mock (OpenCode's are its Go meters, present unless a scene flag removes the subscription).
// Adding an agent to the panel means adding one row here; tab order, switch keys, row counts and width
// expectations below derive from this table, and one assertion in the all-agents scene pins it to the DOM.
const AGENTS = [
  { id: 'claude', name: 'Claude Code', tab: 'Claude', usageSetting: 'claudeUsage', kind: 'priced', limits: true },
  { id: 'codex', name: 'Codex', tab: 'Codex', usageSetting: 'codexUsage', kind: 'priced', limits: true },
  { id: 'opencode', name: 'OpenCode', tab: 'OpenCode', usageSetting: 'opencodeUsage', kind: 'reported', limits: true },
  { id: 'omp', name: 'OMP', tab: 'OMP', usageSetting: 'ompUsage', kind: 'reported', limits: false },
  { id: 'pi', name: 'Pi', tab: 'Pi', usageSetting: 'piUsage', kind: 'reported', limits: false },
  { id: 'antigravity', name: 'Antigravity', tab: 'Antigravity', usageSetting: 'antigravityUsage', kind: 'tokens-only', limits: false },
]
const agentById = Object.fromEntries(AGENTS.map((a) => [a.id, a]))
const enabledAgents = (...ids) => ids.map((id) => agentById[id])
const ACCOUNT_SWITCHES = { openrouter: 'showOpenrouter', deepseek: 'showDeepseek' }
const ACCOUNT_IDS = Object.keys(ACCOUNT_SWITCHES)
// Tab ids in panel order (TABS in the panel), and every Settings switch key (accounts, then agents).
const ALL_TAB_IDS = ['overview', 'balance', ...AGENTS.map((a) => a.id)].join(',')
const ALL_SWITCH_KEYS = [...Object.values(ACCOUNT_SWITCHES), ...AGENTS.map((a) => a.usageSetting)]
// The panel's joinNames (panel/index.html ~1262): "A, B and C". Used where a scene asserts the full list.
const joinNames = (ns, conj = ' and ') => (ns.length > 2 ? ns.slice(0, -1).join(', ') + conj + ns[ns.length - 1] : ns.join(conj))

function findChrome() {
  const candidates = [
    process.env.CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    'google-chrome',
    'google-chrome-stable',
    'chromium',
    'chromium-browser',
    'chrome',
  ].filter(Boolean)
  for (const c of candidates) {
    if (c.includes('/') ? existsSync(c) : spawnSync('which', [c]).status === 0) return c
  }
  return null
}

// The one Chrome spawn path for dump()/drive()/frame(): same flags everywhere, per-caller budget
// (views 6000, drives 45000, width frames 8000 — preserved, not unified) and extra flags (frame needs
// --allow-file-access-from-files for its iframe). Every caller gets the empty-DOM guard: `marker` is the
// rendered-DOM signature that must be present (the panel itself, or frame()'s wrapper iframe), so an
// empty or app-less dump can never read as a pass on any path.
const PANEL_MARKER = /id="app"[^>]*>\s*<\w/
function dump(chrome, file, hash, { budget = 6000, extraFlags = [], marker = PANEL_MARKER } = {}) {
  const url = pathToFileURL(file).href + (hash ? `#${hash}` : '')
  const r = spawnSync(
    chrome,
    ['--headless=new', '--disable-gpu', '--no-sandbox', ...extraFlags, '--enable-logging=stderr', '--v=0', `--virtual-time-budget=${budget}`, '--dump-dom', url],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 90_000 },
  )
  const dom = r.stdout ?? ''
  if (!marker.test(dom)) throw new Error(`Chrome produced no rendered panel for ${hash ? `#${hash}` : file} (${r.error?.message ?? 'empty DOM'})`)
  return { dom, log: r.stderr ?? '' }
}

const stripScripts = (dom) => dom.replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<style\b[\s\S]*?<\/style>/g, '')
const visibleText = (dom) => stripScripts(dom).replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ')

// ---- 1. the inline script parses ----
section('Script')
{
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const main = scripts.sort((a, b) => b.length - a.length)[0]
  const f = join(tmp, 'main.js')
  writeFileSync(f, main)
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' })
  r.status === 0 ? pass('inline script parses') : fail(`script syntax: ${r.stderr.split('\n')[0]}`)
}

section('Plan limit warning rules')
{
  const source = html.match(/function planLimitWarnings\(\) \{[\s\S]*?\n\}/)?.[0]
  const freshnessSource = html.match(/function isFreshPlanWindow\(w\) \{[\s\S]*?\n\}/)?.[0]
  const fresh = new Function('state', `${freshnessSource}; return (w) => isFreshPlanWindow(w);`)
  const compile = source && new Function('state', 'AGENT_IDS', 'AGENTS', 'agentShown', 'isFreshPlanWindow', 'clockText', 'esc', `${source}; return planLimitWarnings;`)
  const now = Date.now()
  const window = (over = {}) => ({ label: '5-hour', minutes: 300, usedPercent: 89, active: true, inferred: false, asOf: now, resetsAt: now + 60_000, ...over })
  const run = (agents, visible = ['claude', 'codex', 'opencode'], refreshMinutes = 5) => {
    const state = { settings: { refreshMinutes }, agents: { agents: Object.entries(agents).map(([kind, windows]) => ({ kind, windows })) } }
    return compile(
      state,
      ['claude', 'codex', 'opencode'],
      Object.fromEntries(AGENTS.slice(0, 3).map((a) => [a.id, a])),
      (kind) => visible.includes(kind), fresh(state),
      () => '12:34 PM', String,
    )()
  }
  const verify = (name, ok) => (ok ? pass(name) : fail(name))
  const healthy = run({ claude: [window({ usedPercent: 89 })] })
  const boundary = run({ claude: [window({ usedPercent: 90 })] })
  const exhausted = run({ claude: [window({ usedPercent: 100 })] })
  const providersHealthy = run(Object.fromEntries(['claude', 'codex', 'opencode'].map((kind) => [kind, [window({ usedPercent: 50 })]])))
  const providersLow = run(Object.fromEntries(['claude', 'codex', 'opencode'].map((kind) => [kind, [window({ usedPercent: 90 })]])))
  const providersExhausted = run(Object.fromEntries(['claude', 'codex', 'opencode'].map((kind) => [kind, [window({ usedPercent: 100 })]])))
  const excluded = run({
    claude: [window({ active: false }), window({ inferred: true }), window({ asOf: now - 16 * 60 * 1000 }), window({ asOf: null }), window({ resetsAt: null }), window({ resetsAt: now - 1000 })],
    codex: [window({ usedPercent: 100 })],
  }, ['claude'])
  const providersUnavailable = run(Object.fromEntries(['claude', 'codex', 'opencode'].map((kind) => [kind, [
    window({ active: false }), window({ inferred: true }), window({ asOf: now - 16 * 60 * 1000 }),
    window({ asOf: null }), window({ resetsAt: null }), window({ resetsAt: now - 1000 }),
  ]])))
  const deduped = run({ opencode: [window({ usedPercent: 100 }), window({ usedPercent: 100 })] })
  const freshLong = fresh({ settings: { refreshMinutes: 120 } })(window({ asOf: now - 120 * 60 * 1000 }))
  const staleLong = fresh({ settings: { refreshMinutes: 120 } })(window({ asOf: now - 126 * 60 * 1000 }))
  const freshShort = fresh({ settings: { refreshMinutes: 5 } })(window({ asOf: now - 14 * 60 * 1000 }))
  const staleShort = fresh({ settings: { refreshMinutes: 5 } })(window({ asOf: now - 16 * 60 * 1000 }))
  verify('11% remaining stays quiet while exactly 10% warns with agent, window and reset time', healthy.length === 0 && boundary.length === 1 && /Claude Code/.test(boundary[0].html) && /5-hour/.test(boundary[0].html) && /12:34 PM/.test(boundary[0].html))
  verify('Claude, Codex and OpenCode stay quiet when healthy, warn at 10%, and mark exhaustion as danger', providersHealthy.length === 0 && providersLow.length === 3 && providersLow.every((w) => w.tone === 'warning') && providersExhausted.length === 3 && providersExhausted.every((w) => w.tone === 'danger'))
  verify('an exhausted window is a danger alert and hidden, inactive, inferred, stale or unavailable windows are skipped', exhausted.length === 1 && exhausted[0].tone === 'danger' && excluded.length === 0)
  verify('inactive, inferred, stale, missing, resetless and expired readings are skipped for every limits agent', providersUnavailable.length === 0)
  verify('OpenCode low windows are included and duplicate alerts for one window are suppressed', deduped.length === 1 && /OpenCode/.test(deduped[0].html))
  verify('freshness follows configured polling up to 120 minutes, with a five-minute grace', freshLong && !staleLong && freshShort && !staleShort)
}

const chrome = findChrome()
if (!chrome) {
  console.log('\nChrome/Chromium not found: skipped the rendering checks (set CHROME).')
  process.exit(failures ? 1 : 2)
}

// ---- 2. every view renders what it should, with no junk values ----
// Scenes are the mock's URL flags: OpenRouter alone by default, #deepseek for both accounts, #ds-only, #setup, and
// the error and stale states of each account (see makeMock in the panel).
section('Views')
// Numeric literals are not re-verified here where a unit test already proves the value layer; these views
// keep the rendering facts instead (a percent is shown, a recorded dollar amount is shown, tokens are shown).
// Dropped, with their unit twins: agent limit percents (41/72 Claude, 34/59 Codex, 18/46/31 OpenCode Go) —
// src/core/claude-limits.test.ts 'a reported limit shows its percent and reset', src/core/agents.test.ts
// 'Codex limit reports are read with their reset times', src/core/opencode-go.test.ts 'meters become
// windows: used percent while counting'; Pi's $0.34 and token figures — src/core/agent-insights.test.ts
// 'recorded harnesses use their own cost for OpenCode, OMP and Pi, not list prices'; the Overview token
// compact (518M) — agent-insights.test.ts 'daily rows are sparse, ordered and add up to the all-retained
// totals'. Retained on purpose: account/budget/key figures (they are the scene's own settings and provider
// fixtures, rendered verbatim) and one Balance spot-check (59% left = Claude's 5-hour window inverted by
// the panel; no unit test covers the panel's 100-used conversion).
const views = [
  ['Account-only home shows both current balances without an empty agent card', 'dark,deepseek', ['Current balances', 'OpenRouter', '$33.34', 'DeepSeek', '$12.50']],
  ['Account-only home is readable in light theme', 'light,deepseek', ['Current balances', 'OpenRouter', 'DeepSeek']],
  ['Account-only home shows OpenRouter alone', 'dark', ['Current balances', 'OpenRouter', '$33.34']],
  ['Account-only home shows DeepSeek alone', 'dark,ds-only', ['Current balances', 'DeepSeek', '$12.50']],
  ['Overview, monthly budget on one account', 'dark,budget', ['Monthly budget', 'Budget $25.00', 'over budget']],
  ['Overview, monthly budget across accounts', 'dark,deepseek,budget', ['Monthly budget', 'Budget $25.00', 'pace ~', 'accounts only']],
  ['A non-USD DeepSeek balance does not hide the USD account budget total', 'dark,deepseek,cny,budget', ['Monthly budget', 'so far this month', 'Budget $25.00']],
  ['key warnings on Overview', 'dark', ['expires', 'has used 94% of its']],
  ['OpenRouter page', 'dark,tab=openrouter', ['Spend period', 'Balance and spend', 'from OpenRouter', 'Credits a day', 'Spend', 'pace ~', 'Models', 'Token mix', 'cache hit', 'Activity', 'API keys'], { period: 'month' }],
  ['OpenRouter page, light', 'light,tab=openrouter', ['Token mix', 'Activity', 'API keys'], { period: '30d' }],
  ['OpenRouter on Today: one figure, no one-bar chart, and models wait for the day to end', 'dark,tab=openrouter', ['Spend period', 'so far, UTC day', 'after the day ends', 'API keys · today']],
  ['OpenRouter alone with yesterday-only daily data marks Today unavailable and refreshes it', 'dark,stale-day,refresh-check,tab=openrouter', ['has not been read today', 'Today’s spend unavailable', 'Automatic refresh requested: 1', 'API keys']],
  ['A stale OpenRouter account refreshes even while connected DeepSeek is fresh', 'dark,deepseek,stale-day,refresh-check,tab=openrouter', ['has not been read today', 'Today’s spend unavailable', 'Automatic refresh requested: 1', 'OpenRouter', 'DeepSeek']],
  ['DeepSeek alone with an old reading stays visibly offline and refreshes it', 'dark,ds-only,ds-stale,refresh-check,tab=deepseek', ['DeepSeek', 'offline', 'Try again', 'Automatic refresh requested: 1']],
  ['comparison', 'dark,tab=openrouter', ['prior 6 days'], { period: '7d' }],
  ['comparison needs history', 'dark,new,tab=openrouter', ['No spend recorded yet'], { period: '7d' }],
  ['tokens measure', 'dark,tab=openrouter', ['Tokens', 'cache hit', 'tokens in total', 'full days'], { measure: 'tokens', period: '30d' }],
  ['open sections', 'dark,open,tab=openrouter', ['prompt to output', 'Cached prompt', 'Click a day to select it'], { period: '30d' }],
  ['7-day period', 'dark,tab=openrouter', ['last 7 days', 'today and 6 days before'], { period: '7d' }],
  ['many models', 'dark,many,tab=openrouter', ['13 used', 'extra-model-7'], { period: '30d' }],
  ['keys on the OpenRouter page', 'dark,tab=openrouter', ['API keys', 'active keys', 'small keys', 'Inactive keys', '2 keys'], { period: '30d' }],
  ['key health', 'dark,tab=openrouter', ['Expires', 'Near limit', 'monthly limit']],
  ['DeepSeek tab', 'dark,deepseek,tab=deepseek', ['Spend period', 'Balance and spend', 'Can make calls', 'Spend per day', '≈ this month', 'Balance trend', 'What DeepSeek reports', 'From DeepSeek', 'Worked out here', 'Runs out around', 'Top-ups seen', 'only reports your balance', 'Top up', 'This month', 'A day', 'pace ≈'], { period: 'month' }],
  ['DeepSeek page, light', 'light,ds-only,tab=deepseek', ['Balance and spend', 'Spend per day', '≈ last 30 days'], { period: '30d' }],
  ['OpenRouter tab without OpenRouter', 'light,ds-only,tab=openrouter', ['Connect OpenRouter', 'management key', 'encrypted secret store']],
  ['DeepSeek tab without DeepSeek', 'dark,tab=deepseek', ['Connect DeepSeek', 'API key', 'worked out here from how the balance moves']],
  ['settings', 'dark,deepseek,tab=settings', ['Settings', 'Back', 'Accounts', 'Connect either or both', 'Appearance', 'Banner', 'Quiet', 'Alerts and budgets', 'both accounts', 'Low balance', 'Data', 'Refresh every', 'Count BYOK usage', 'Days follow UTC', 'Orca Settings › Plugins']],
  ['settings list a missing account the same way', 'dark,tab=settings', ['Not connected', 'Connect DeepSeek', 'Connected']],
  ['coloured banner without harness data stays honest', 'dark,coloured,banner=gold,vivid', ['Coding harness spend', 'No harness spend yet']],
  ['coloured banner, both accounts', 'light,deepseek,coloured,banner=graphite', ['Coding harness spend']],
  ['setup (nothing connected)', 'dark,setup', ['Connect an account', 'either one is enough', 'Connect OpenRouter', 'Connect DeepSeek', 'management key', 'API key', 'encrypted secret store']],
  ['empty (connected, nothing spent)', 'dark,empty,tab=openrouter', ['No spend recorded yet', 'Refresh now']],
  ['new account', 'dark,new,tab=openrouter', ['No spend recorded yet', 'No API keys']],
  ['OpenRouter stale', 'dark,stale', ['Offline', 'read', '$33.34']],
  ['OpenRouter stale, its tab', 'dark,stale,tab=openrouter', ['OpenRouter offline since', 'Showing cached data', 'HTTP 503']],
  ['OpenRouter offline (no data)', 'dark,offline,deepseek', ['Could not read', 'Current balances', 'DeepSeek']],
  ['OpenRouter key rejected', 'dark,revoked,tab=openrouter', ['Key rejected', 'Replace key', 'OpenRouter rejected']],
  ['low balance', 'dark,low', ['Current balances', 'OpenRouter']],
  ['DeepSeek low warning', 'light,deepseek-low', ['DeepSeek has about 2 days left']],
  ['DeepSeek waiting for a reading', 'dark,ds-only,ds-waiting,tab=deepseek', ['Waiting for the first balance reading', 'Read it now']],
  ['DeepSeek error (nothing read)', 'dark,ds-only,ds-error,tab=deepseek', ["Couldn't read the DeepSeek balance", 'Try again', "Couldn't read DeepSeek"]],
  ['DeepSeek stale', 'light,deepseek,ds-stale,tab=deepseek', ["Couldn't read DeepSeek since", 'Showing the last reading', 'Try again']],
  ['DeepSeek stale on Overview', 'light,deepseek,ds-stale', ['DeepSeek', 'Offline · read', '$12.50']],
  ['DeepSeek key rejected', 'light,deepseek,ds-rejected,tab=deepseek', ['Key rejected', 'Replace key', 'DeepSeek rejected']],
  ['Claude Code on: estimates, its real limits from Anthropic, and models', 'dark,claude,tab=claude', ['Claude Code', 'estimate', 'Today', 'Spend', 'Tokens', 'so far, UTC day', '% used', 'reported by Claude', 'so far', 'Plan', 'Max 20x', 'resets in', 'claude-opus-5-5', 'How this is worked out', 'Read now', 'never saved, logged or shown']],
  ['Claude limits still being asked for say so, and what to do if macOS asks', 'dark,claude-limits-pending,tab=claude', ['Asking Anthropic for your limits', 'choose Allow', 'worked out']],
  ['Claude limits that could not be read say why, keep a worked-out window and offer a retry', 'dark,claude-limits-error,tab=claude', ["didn't accept Claude Code's sign-in", 'worked out from your messages', 'Try again', 'worked out']],
  ['Codex on: estimates, the limits it reports and models', 'dark,codex,tab=codex', ['Codex', 'estimate', 'Plan', 'Plus', 'Today', 'Spend', 'Tokens', 'resets in', '% used', 'Weekly', 'reported by Codex', 'gpt-6.1-sol', 'How this is worked out', 'Read now']],
  ['Claude Code while the first read is running', 'dark,agents-scanning,tab=claude', ['Reading your session files', '(26%)']],
  ['Balance: collapsed plan limits and separate balances', 'dark,deepseek,agents,tab=balance', ['Plans', 'reported limits and resets', 'Plan limits', 'Balances', 'each account on its own', '$33.34', '$12.50']],
  ['Balance plan limits stay readable in light theme', 'light,deepseek,agents,tab=balance', ['Plan limits', 'Balances', 'each account on its own']],
  ['Agent usage shows all six compact rows and keeps account spend separate', 'dark,deepseek,agents', ['OpenRouter', 'DeepSeek', ...AGENTS.map((a) => a.name), 'Agent usage', 'Estimated and recorded costs', 'How this is calculated', 'Antigravity is counted in tokens only', 'not a subscription bill', 'not counted twice']],
  ['Agent usage in light theme keeps all six rows', 'light,deepseek,agents', ['Agent usage', ...AGENTS.map((a) => a.name), 'Estimated and recorded costs']],
  ['Agent usage remains visible while a scan runs', 'dark,agents-scanning', ['Agent usage']],
  ['Balance never gives an inferred limit a percentage', 'dark,claude-limits-error,tab=balance', ['Not reported', 'no exact percentage', '5-hour', 'Worked out from your messages']],
  ['Antigravity: tokens only, with no made-up cost, on its own page', 'dark,antigravity,tab=antigravity', ['Antigravity', 'tokens only', 'Tokens', 'No public price', 'Tokens per day', 'gemini-4-hydrogen-low', 'How this is worked out', 'never message text', 'It reports no limits'], { period: '7d' }],
  ['Pi: recorded cost, tokens and models on its own page', 'dark,pi,tab=pi', ['Pi', 'recorded', 'Today', 'Spend', 'Tokens', 'anthropic/claude-sonnet-5-5', 'went through provider keys', 'How this is worked out']],
  ['OpenCode with Go: recorded cost, Go meters with percent and reset, and its models', 'dark,opencode,tab=opencode', ['recorded', 'Today', 'This month', '% used', 'Monthly', 'reported by OpenCode Go', 'glm-5.2', 'never saved, logged or shown', 'went through provider keys'], { period: 'month' }],
  ['OpenCode without a Go subscription shows its cost and no limits section', 'dark,opencode-nogo,tab=opencode', ['recorded', 'This month']],
  ['OpenCode Go limits that could not be read say why and offer a retry', 'dark,opencode,opencode-limits-error,tab=opencode', ["didn't accept your sign-in", 'Try again']],
  ['OMP: recorded cost, the part through OpenRouter and DeepSeek, and models', 'dark,omp,tab=omp', ['recorded', 'Today', 'deepseek/deepseek-v4.1-flash', 'went through provider keys', 'counts it here in full']],
  ['A Codex limit nearly used', 'light,agents-low,tab=codex', ['93% used']],
  ['An agent with no usage yet', 'dark,codex,agents-none,tab=codex', ['No Codex usage found']],
  ['DeepSeek in yuan stays in its own currency in Balance', 'dark,deepseek,cny,tab=balance', ['$33.34', '¥12.50', 'Balances', 'each account on its own', 'CNY']],
  ['keys labelled by agent', 'dark,tab=openrouter,agents', ['Claude Code', 'Codex', 'n8n', 'Not labelled'], { period: '30d' }],
  ['keys with no labels hint at it', 'dark,tab=openrouter', ['set “Used by”']],
]
// Seeds the panel's remembered range/measure in a temp copy, since the hash only picks the view and the scene.
// This is the one seeding helper for views, drives and width frames; the seeding script runs before the
// panel's own script, so seeded prefs are what loadPrefs sees (a localStorage.clear() inside a drive was
// only ever after-the-fact). Scenes without explicit prefs seed the panel defaults (Today; measure unset
// is the panel's Cost default), which is what a fresh profile gave them before.
const DEFAULT_PREFS = { period: 'today' }
function seededHtml(prefs) {
  return html.replace('<script>', () => `<script>try{localStorage.setItem('fishbone-api-usage:prefs',JSON.stringify(${JSON.stringify(prefs)}))}catch(e){}</script><script>`)
}
function seeded(prefs) {
  const f = join(tmp, `seeded-${Object.values(prefs).join('-')}.html`)
  writeFileSync(f, seededHtml(prefs))
  return f
}

// CHECK_ONLY=<regex> runs only the views and behaviours whose name, scene or steps match it (handy when the
// machine is slow). It applies consistently to Views, Behaviours, HTML injection, Widths and Listing images;
// the one place it intentionally does not apply is the inline-script parse at the top (no scene, needed always).
const only = process.env.CHECK_ONLY ? new RegExp(process.env.CHECK_ONLY, 'i') : null
const wanted = (label) => !only || only.test(label)
// One apostrophe-insensitive match for missing text: both sides lose ' and ’ before comparing, so a copy
// typography change (straight vs curly quote) is not a failure, and scenes asserting "Couldn't …" still
// match the panel's straight quotes (verified: the panel uses ' throughout, no ’ anywhere).
const norm = (s) => s.toLowerCase().replace(/['’]/g, '')
for (const [name, hash, expect, prefs] of views) {
  if (!wanted(`${name} ${hash}`)) continue
  let dom, log
  try {
    ;({ dom, log } = dump(chrome, seeded(prefs ?? DEFAULT_PREFS), hash))
  } catch (e) {
    fail(`${name}: ${e.message}`)
    continue
  }
  const text = visibleText(dom)
  const textNorm = norm(text)
  const missing = expect.filter((s) => !textNorm.includes(norm(s)))
  const junk = ['NaN', 'Infinity', 'undefined', '[object'].filter((s) => text.includes(s))
  const errors = log.split('\n').filter((l) => /Uncaught|TypeError|ReferenceError/.test(l))
  const problems = [
    ...(missing.length ? [`missing text: ${missing.join(', ')}`] : []),
    ...(junk.length ? [`junk in UI: ${junk.join(', ')}`] : []),
    ...(errors.length ? [`console error: ${errors[0].slice(0, 120)}`] : []),
  ]
  problems.length ? fail(`${name}: ${problems.join('; ')}`) : pass(name)
}

// ---- 3. hostile names must come out escaped ----
section('HTML injection')
{
  const injTabs = ['overview', 'openrouter', 'deepseek', 'settings'].filter((tab) => wanted(`HTML injection ${tab} dark,deepseek,open,tab=${tab}`))
  if (!injTabs.length) {
    // CHECK_ONLY matched no injection tab: skipped like every other filtered section.
  } else {
  const payload = '<img src=x onerror=window.PWN=1 class=pwn>'
  let poisoned = html
  let hits = 0
  for (const name of ['anthropic/claude-sonnet-4.5', 'openai/gpt-5-mini', 'google/gemini-2.5-flash', 'prod-api', 'staging', 'n8n automations', 'laptop-cli', 'sk-…9f2a']) {
    for (const q of ["'", '"']) {
      if (poisoned.includes(q + name + q)) {
        poisoned = poisoned.replaceAll(q + name + q, q + name + payload + q)
        hits++
      }
    }
  }
  hits >= 4 ? pass(`poisoned ${hits} mock names`) : fail(`could not find the mock names to poison (${hits}); update the list in this script`)
  const f = join(tmp, 'poisoned.html')
  writeFileSync(f, poisoned)
  for (const tab of injTabs) {
    let dom
    try {
      ;({ dom } = dump(chrome, f, `dark,deepseek,open,tab=${tab}`))
    } catch (e) {
      fail(`${tab}: ${e.message}`)
      continue
    }
    const body = stripScripts(dom)
    const live = (body.match(/<img\b/g) || []).length
    live === 0 ? pass(`${tab}: no live <img> from hostile names`) : fail(`${tab}: ${live} live <img> element(s) came from hostile data`)
  }
  }
}

// ---- 4. click-through behaviours (a script driven inside the page, like a person would) ----
section('Behaviours')
function drive(hash, steps, prefs) {
  if (!wanted(`${hash} ${steps}`)) return []
  const f = join(tmp, `drive-${hash.replace(/\W+/g, '-')}-${Math.random().toString(36).slice(2, 7)}.html`)
  const driver = `<script>(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const results = [];
    const check = (name, ok) => results.push([name, !!ok]);
    const $ = (s) => document.querySelector(s);
    const $$ = (s) => [...document.querySelectorAll(s)];
    const txt = () => document.body.innerText;
    const click = async (s) => { const el = $(s); if (!el) { check('missing element ' + s, false); return false; } el.click(); await wait(250); return true; };
    const key = async (el, k) => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); await wait(150); };
    // OpenRouter and DeepSeek are pages inside Balance: get there the way a person does, through its row.
    const nav = async (id) => { await click('[data-act="menu"]'); await click('.menu [data-act="tab"][data-val="' + id + '"]'); await wait(300); };
    const tab = async (id) => {
      if (id === 'openrouter' || id === 'deepseek') { await nav('balance'); await click('.lbal[data-val="' + id + '"]'); await wait(300); return; }
      if (id === 'overview' || id === 'balance') { await nav(id); return; }
      await nav('overview'); await click('.src-row[data-val="' + id + '"]'); await wait(300);
    };
    // Named settles, one per purpose (the mock host answers each request after 350ms). Where the panel
    // exposes state to wait on, the helpers below poll for it; where a reload repaints identical data
    // (refreshAndWait, settings.changed fan-out, extra initial-load margin) there is no DOM signal, so
    // the one named settle for that purpose is kept instead of scattered magic numbers.
    const INITIAL_WAIT = 900;
    const INITIAL_SETTLE = 1300;
    const RELOAD_SETTLE = 600;
    const SETTINGS_SETTLE = 1300;
    const REFRESH_SETTLE = 900;
    const SAVE_SETTLE = 1600;
    const waitFor = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (fn()) return true; } catch (e) {} await wait(100); } try { return !!fn(); } catch (e) { return false; } };
    // The AGENTS table from the top of check-panel.mjs, injected so steps derive ids/names/switches from it.
    const AGENTS = ${JSON.stringify(AGENTS)};
    const ACCOUNT_SWITCHES = ${JSON.stringify(ACCOUNT_SWITCHES)};
    const ALL_SWITCH_KEYS = ${JSON.stringify(ALL_SWITCH_KEYS)};
    const agentById = Object.fromEntries(AGENTS.map((a) => [a.id, a]));
    const agentIds = AGENTS.map((a) => a.id);
    const enabled = (...ids) => ids.map((id) => agentById[id]);
    const EXPECTED_ALL_TABS = ${JSON.stringify(ALL_TAB_IDS)};
    const openSettings = async () => { await click('[data-act="menu"]'); await click('[data-act="settings"]'); await waitFor(() => !!$('[data-act="back"]')); };
    // One Settings switch (account show* or agent *Usage): click only if it is not already in place, poll
    // the saved settings themselves (the checkbox toggles natively at click, before the save lands), then
    // settle one more round-trip for the agents/report reload the same save triggers.
    const setSource = async (key, on) => {
      const el = $('[data-set="' + key + '"]');
      if (!el) { check('missing switch ' + key, false); return false; }
      if (el.checked !== on) el.click();
      const end = Date.now() + 4000;
      let saved = false;
      while (!saved && Date.now() < end) { try { const s = await window.orca.plugin.request('settings.get'); saved = !!s && s[key] === on; } catch (e) { saved = false; } }
      await wait(RELOAD_SETTLE);
      return saved;
    };
    // A quiet report reload repaints the same mock data, so nothing observable changes when it lands;
    // REFRESH_SETTLE (status/report chain is two parallel 350ms mock requests, plus margin) is the wait.
    const refreshAndWait = async () => { window.orca.emit('report.changed', { at: Date.now() }); await wait(REFRESH_SETTLE); };
    try { await wait(INITIAL_WAIT); ${steps} } catch (e) { check('script error: ' + e.message + ' at ' + String(e.stack || '').split(String.fromCharCode(10))[1]?.trim().slice(0, 160), false); }
    document.body.insertAdjacentHTML('beforeend', '<pre id="__results">' + JSON.stringify(results) + '</pre>');
  })();</script>`
  // A function replacement: the driver's own `$$` and `$'` must not be read as replacement patterns.
  // Drives seed explicit prefs (default Today) before the panel loads, via the one seededHtml helper.
  writeFileSync(f, seededHtml(prefs ?? DEFAULT_PREFS).replace('</body>', () => `${driver}</body>`))
  const { dom } = dump(chrome, f, hash, { budget: 45_000 })
  const m = stripScripts(dom).match(/<pre id="__results">([\s\S]*?)<\/pre>/)
  if (!m) return [['the driver did not finish', false]]
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'))
}
const report = (results) => results.forEach(([name, ok]) => (ok ? pass(name) : fail(name)))

try {
  // The header, the tabs and the menu: structure and keyboard.
  report(drive('dark,deepseek,claude,codex', `
    check('the compact header keeps the brand, refresh and More controls without account names or spend', !!$('.fb-head h1 svg') && !!$('[data-act="refresh"]') && !!$('[data-act="menu"]') && !$('.hd-ctx') && !$('.hd-headline'));
    check('Overview is home and destinations are no longer tabs', $('#tabpanel').dataset.page === 'overview' && !$('[role="tablist"]') && !$('[role="tab"]') && $('#page-title').innerText === 'Overview');
    const rows = $$('.srcs .src-row');
    const rowH = rows.map((r) => r.getBoundingClientRect().height);
    check('every switched-on agent is one compact Overview row with one amount, and there are no agent cards', rows.length === enabled('claude', 'codex').length && rows.map((r) => r.dataset.val).sort().join() === enabled('claude', 'codex').map((a) => a.id).sort().join() && rowH.every((h) => h <= 44) && rows.every((r) => r.querySelectorAll('.d').length === 1 && !r.querySelector('.t') && !r.querySelector('.m')) && !$('.acard'));
    check('there is no provider line on the harness spend Overview', !$('.src-row[data-val="openrouter"]') && !$('.src-row[data-val="deepseek"]'));
    check('each line is a button whose name says the agent, amount, period, basis and tokens', rows.every((r) => /^(Claude Code|Codex): ≈?\\$[\\d.,]+\\+? today, (estimate|recorded), .+ tokens\\. Details$/.test(r.getAttribute('aria-label'))));
    await click('[data-act="menu"]');
    check('More provides Overview, Balance, Settings, top-ups and CSV export', !!$('.menu [data-val="overview"]') && !!$('.menu [data-val="balance"]') && !!$('.menu [data-act="settings"]') && /Add OpenRouter credits/.test($('.menu').innerText) && /Top up DeepSeek/.test($('.menu').innerText) && $$('.menu [data-act="export"]').length === 3);
    await click('.menu [data-val="balance"]');
    check('Balance opens as a named detail page with Back', $('#tabpanel').dataset.page === 'balance' && $('#page-title').innerText === 'Balance' && !!$('[data-fk="page-back"]'));
    await key(document.activeElement, 'Escape');
    check('Escape returns to Overview', $('#tabpanel').dataset.page === 'overview');
  `))
  report(drive('dark,deepseek,agents', `
    check('Home begins with both current balances, then one agent period and usage figure', $$('.balance-section .lbal').length === 2 && $$('.pbar [role="radio"]').length === 5 && $$('.total-figure').length === 1 && $('.balance-section').getBoundingClientRect().top < $('.pbar').getBoundingClientRect().top && $('.pbar').getBoundingClientRect().top < $('.total-card').getBoundingClientRect().top);
    const alertIds = $$('.warns [data-act="dismiss-warn"]').map((x) => x.dataset.val);
    check('Home renders one alert for each warning id', alertIds.length === new Set(alertIds).size);
    check('Home starts with routine plan limits collapsed', $('[data-fk="plan-limits"]').getAttribute('aria-expanded') === 'false' && $('#plan-limits-body').hidden);
    for (const id of ['claude', 'codex', 'opencode', 'omp', 'pi', 'antigravity']) {
      const row = $('.src-row[data-val="' + id + '"]'); row.focus(); await click('.src-row[data-val="' + id + '"]');
      check('Home agent row opens its named page: ' + id, $('#tabpanel').dataset.page === id && $('#page-title').innerText === agentById[id].tab);
      await click('[data-fk="page-back"]');
      check('Home focus returns to agent row: ' + id, $('#tabpanel').dataset.page === 'overview' && document.activeElement.dataset.fk === 'row:' + id);
    }
    for (const id of ['openrouter', 'deepseek']) {
      const balanceRow = $('.balance-section .lbal[data-val="' + id + '"]');
      const origin = balanceRow.dataset.fk;
      balanceRow.focus(); await click('.balance-section .lbal[data-val="' + id + '"]');
      check('Home provider row opens its named page: ' + id, $('#tabpanel').dataset.page === id && $('#page-title').innerText === (id === 'openrouter' ? 'OpenRouter' : 'DeepSeek'));
      await click('[data-fk="page-back"]');
      check('Home focus returns to provider row: ' + id, $('#tabpanel').dataset.page === 'overview' && document.activeElement.dataset.fk === origin);
    }
  `))
  report(drive('dark,deepseek,agents,budget', `
    check('Account budget appears once, outside Agent usage, with its account scope', $$('#h-budget').length === 1 && $$('.budget').length === 1 && !$('.total-card .budget') && /accounts only/.test($('#h-budget').innerText));
    check('Home has one period selector and one agent total with a configured budget', $$('.pbar').length === 1 && $$('.total-figure').length === 1);
  `))
  report(drive('light,deepseek,ds-stale,agents', `
    const or = $('.balance-section .lbal[data-val="openrouter"]'), ds = $('.balance-section .lbal[data-val="deepseek"]');
    check('A stale DeepSeek reading stays on its own row while OpenRouter remains fresh', !!or && !!ds && !/Offline/.test(or.innerText) && /Offline · read/.test(ds.innerText));
    check('Stale account health is not repeated above the balance rows', !$('.page-attn') && !$('.notice.warn'));
  `))
  report(drive('dark,deepseek,agents,tab=balance', `
    await click('.lbal[data-val="openrouter"]');
    check('a Balance row opens its account page with a named header', /Token mix/.test(txt()) && $('#tabpanel').dataset.page === 'openrouter' && $('#page-title').innerText === 'OpenRouter');
    await key(document.activeElement, 'Escape');
    check('Escape returns to the originating Balance row and restores focus', /each account on its own/.test(txt()) && $('#tabpanel').dataset.page === 'balance' && document.activeElement.dataset.fk === 'balance:openrouter');
  `))
  report(drive('dark,deepseek,agents', `
    await click('[data-act="menu"]'); await click('.menu [data-val="balance"]');
    await click('.lbal[data-val="openrouter"]');
    await key(document.activeElement, 'Escape');
    await key(document.activeElement, 'Escape');
    check('Back through an account and Balance returns to Overview', $('#tabpanel').dataset.page === 'overview');
  `))
  report(drive('dark,deepseek,claude,codex', `
    for (const [id, marker] of [['openrouter', 'Token mix'], ['deepseek', 'What DeepSeek reports'], ['overview', 'Agent usage']]) {
      await tab(id); check('the ' + id + ' page shows its content', txt().includes(marker));
    }
    await tab('deepseek');
    check('the account detail page keeps its spend, estimate mark and balance', /Balance/.test($('#tabpanel').innerText) && /≈\\$0\\.90/.test($('#tabpanel').innerText) && /Can make calls/.test($('#tabpanel').innerText));
    await tab('claude');
    check('the Claude page shows the selected period only, not every period at once', /Spend/.test($('#tabpanel').innerText) && !/Last 7 days|Last 30 days|All time|Tokens, 7 days/.test($('#tabpanel .quad').innerText));
    check('the footer gives each connected account its own read time', /(OpenRouter|DeepSeek) (just now|\\d+ min ago|\\d+ h ago|yesterday|\\d+ d ago)/.test($('.p-foot').innerText));
  `))
  report(drive('dark,deepseek,claude', `
    await tab('claude'); await click('[data-act="menu"]');
    check('the navigation menu opens with focus inside', !!$('.menu[role="menu"]') && !!document.activeElement.closest('.menu') && $('[data-act="menu"]').getAttribute('aria-expanded') === 'true');
    await key(document.activeElement, 'ArrowDown');
    check('keyboard arrows reach the next menu action', document.activeElement.dataset.act === 'add-credits');
    await key(document.activeElement, 'Escape');
    check('Escape closes the menu before navigation and returns focus to More', !$('.menu') && document.activeElement.dataset.act === 'menu' && $('#tabpanel').dataset.page === 'claude');
    await click('[data-act="menu"]'); await click('.menu [data-act="settings"]');
    check('Settings opens from a detail page with Back and no tab roles', !!$('[data-act="back"]') && !$('[role="tablist"]') && /Alerts and budgets/.test(txt()));
    await click('[data-act="ds-remove"]'); await key(document.activeElement, 'Escape');
    check('Escape closes a confirmation before leaving Settings', !$('[data-act="ds-remove-yes"]') && !!$('[data-fk="back"]'));
    await key(document.activeElement || document.body, 'Escape');
    check('Escape leaves Settings on the detail page it came from', !$('[data-fk="back"]') && $('#tabpanel').dataset.page === 'claude' && !!$('[data-fk="page-back"]'));
    await openSettings(); await click('[data-fk="back"]');
    check('Back returns from Settings without restoring a tab strip', !$('[data-fk="back"]') && !$('[role="tablist"]') && $('#tabpanel').dataset.page === 'claude');
    await click('[data-fk="page-back"]');
    check('the detail Back still returns to its originating agent row after Settings', $('#tabpanel').dataset.page === 'overview' && document.activeElement.dataset.fk === 'row:claude');
  `))
  report(drive('dark,deepseek,tab=left', `
    check('the legacy left preview hash opens the Balance detail page', $('#tabpanel').dataset.page === 'balance' && $('#page-title').innerText === 'Balance');
  `, { ...DEFAULT_PREFS, tab: 'left', period: '7d' }))
  report(drive('dark,deepseek,hide-deepseek', `
    check('a hidden DeepSeek account never appears in the footer', !$('.p-foot').innerText.includes('DeepSeek'));
  `))
  // The OpenRouter tab: range, measure, models, background refreshes, and Settings forms surviving refreshes.
  report(drive('dark,tab=openrouter', `
    await click('[data-act="period"][data-val="7d"]'); await wait(500);
    check('switching to 7D updates the labels', /last 7 days/.test(txt()));
    await click('[data-act="measure"][data-val="tokens"]'); await wait(500);
    check('switching to Tokens retitles the chart', $('#h-spend') && $('#h-spend').textContent === 'Tokens');
    await click('[data-act="measure"][data-val="cost"]'); await wait(500);
    await click('[data-act="model"]'); await wait(200);
    check('clicking a model opens its details inline', !!$('.mdetail') && /Requests/.test($('.mdetail').innerText) && /Cache hit/.test($('.mdetail').innerText));
    check('a selected model is drawn in the chart', !!$('.chart.sel') && !!$('.chart .b-model'));
    await click('[data-act="model"][aria-expanded="true"]'); await wait(200);
    check('clicking it again closes the details', !$('.mdetail'));
    check('attention remains visible in the page warning area, with no tab roles', !!$('.warns, .page-attn') && !$('[role="tab"]'));
    window.scrollTo(0, 400); await wait(200);
    const before = window.scrollY;
    await refreshAndWait();
    check('a background refresh does not move the scroll position', before > 100 && Math.abs(window.scrollY - before) < 5);
    window.scrollTo(0, 0);
    await openSettings();
    await click('[data-act="replace"]');
    const k = $('#mgmt'); k.value = 'sk-or-v1-half-typed'; k.focus();
    await refreshAndWait();
    check('a key being typed survives a background refresh', $('#mgmt') && $('#mgmt').value === 'sk-or-v1-half-typed');
    const mins = $('[data-fk="set:refreshMinutes"]');
    if (mins) { mins.focus(); mins.value = '4'; await refreshAndWait(); }
    const mins2 = $('[data-fk="set:refreshMinutes"]');
    check('a number being typed survives a background refresh', !!mins2 && mins2.value === '4');
    await click('[data-act="disconnect-ask"]');
    check('Disconnect asks for confirmation first', !!$('[data-act="disconnect-yes"]'));
    await click('[data-act="disconnect-no"]');
    check('cancelling keeps the connection', !$('[data-act="disconnect-yes"]') && /reads credits, activity and keys/.test(txt()));
    check('the panel has no status bar switch', !$('[data-set="statusBar"]'));
  `))
  // The chart and heatmap.
  report(drive('dark,tab=openrouter', `
    await click('[data-act="period"][data-val="30d"]'); await click('[data-act="measure"][data-val="cost"]'); await wait(600);
    const over = (el) => el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    const bars = () => $$('.chart .hit');
    check('the chart has a bar for each day', bars().length >= 30);
    const day = bars()[bars().length - 3];
    over(day); await wait(150);
    check('hovering a day shows that day in the readout', /\\d+ models?/.test($('#u-readout').innerText) && !/last 30 days/.test($('#u-readout').innerText));
    check('hovering leaves Models and Token mix alone', /last 30 days/.test($('#h-models').innerText) && /last 30 days/.test($('#h-mix').innerText));
    day.parentNode.querySelector('.hit').dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })); await wait(150);
    check('leaving the chart puts the range back in the readout', /last 30 days/.test($('#u-readout').innerText));
    const boxH = $('#u-models .mbox').offsetHeight;
    bars()[bars().length - 3].dispatchEvent(new MouseEvent('click', { bubbles: true })); await wait(250);
    check('clicking a bar selects the day', !!$('[data-act="unpin"]') && !!$('.chart .col.dim'));
    check('clicking a day switches Models and Token mix to it', !/last 30 days/.test($('#h-models').innerText) && !/last 30 days/.test($('#h-mix').innerText));
    check('the Models box keeps its size when the day changes', $('#u-models .mbox').offsetHeight === boxH && boxH > 150);
    over(bars()[2]); await wait(150);
    check('a selected day stays while hovering other bars', !!$('[data-act="unpin"]'));
    $('.chart .hit[tabindex="0"]').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); await wait(250);
    check('arrow keys move the selection', !!$('[data-act="unpin"]'));
    await click('[data-act="unpin"]');
    check('the chip clears the selection', !$('[data-act="unpin"]') && /last 30 days/.test($('#h-models').innerText));
    const today = bars()[bars().length - 1];
    today.dispatchEvent(new MouseEvent('click', { bubbles: true })); await wait(250);
    check('today has no per-model split yet and says so', /after the day ends/.test($('#u-models').innerText));
    await click('[data-act="unpin"]');
    check('Token mix and Activity start closed', $('[data-act="toggle"][data-val="mix"]').getAttribute('aria-expanded') === 'false' && !$('#b-mix') && !$('.heat'));
    check('a closed section still shows a one-line summary', /cache hit/.test($('#u-mix').innerText) && /in total/.test($('#heat-ro').innerText));
    await click('[data-act="toggle"][data-val="mix"]');
    check('the arrow opens Token mix', $('[data-act="toggle"][data-val="mix"]').getAttribute('aria-expanded') === 'true' && /Cached prompt/.test($('#b-mix').innerText));
    await click('[data-act="toggle"][data-val="heat"]');
    await refreshAndWait();
    check('open sections stay open after a refresh', !!$('#b-mix') && !!$('.heat'));
    check('the open state is remembered for next time', (JSON.parse(localStorage.getItem('fishbone-api-usage:prefs') || '{}').open || {}).heat === true);
    const cells = $$('.heat .cell');
    check('the heatmap covers 26 weeks', cells.length === 182);
    cells[cells.length - 45].dispatchEvent(new MouseEvent('click', { bubbles: true })); await waitFor(() => !!$('[data-act="unpin"]'));
    check('a heatmap day outside the range widens it and selects the day', $('[data-act="period"][data-val="all"]').getAttribute('aria-checked') === 'true' && !!$('[data-act="unpin"]') && !!$('.heat .cell.pinned'));
    await tab('overview');
    const warns = () => $$('.attn').length;
    const n = warns();
    await click('[data-act="dismiss-warn"]');
    check('a warning on Overview closes with its X', n > 0 && warns() === n - 1);
    await refreshAndWait();
    check('a closed warning stays closed after a refresh', warns() === n - 1);
    check('warnings have no links', !$$('.attn').some((w) => w.querySelector('a, [data-act="tab"]')));
  `))
  // Keys, in their own section of the OpenRouter tab.
  report(drive('dark,tab=openrouter', `
    await click('[data-act="period"][data-val="30d"]'); await wait(600);
    const total = () => $('#h-keys').closest('section').querySelector('.readout .v').innerText;
    const t30 = total();
    check('Keys has no range of its own: the page has one period control', !$('[data-act="krange"]') && !$('[data-act="range"]') && $$('[data-act="period"]').length === 5);
    await click('[data-act="period"][data-val="7d"]'); await wait(600);
    check('Keys follow the period', /last 7 days/.test($('#h-keys').innerText) && total() !== t30);
    await click('[data-act="period"][data-val="all"]'); await wait(600);
    check('All shows lifetime key spend', /all time/.test($('#h-keys').innerText));
    await click('[data-act="period"][data-val="30d"]'); await wait(600);
    await click('[data-act="key"]');
    const d = $('.kitem .mdetail');
    check('clicking a key opens its details inline', !!d && /All time/.test(d.innerText) && /This month/.test(d.innerText) && /Last used/.test(d.innerText));
    await click('[data-act="key"][aria-expanded="true"]');
    check('clicking it again closes them', !$('.kitem .mdetail'));
    check('keys under 1% of spend start hidden behind a button', /Show 2 small keys/.test(txt()) && !/ci-bot/.test($('#h-keys').closest('section').querySelector('.klist2').innerText));
    await click('[data-act="small-keys"]');
    check('the button shows them, faded', $$('.kitem.faded').length === 2 && /ci-bot/.test(txt()) && /Hide 2 small keys/.test(txt()));
    check('keys that need attention are never hidden', /n8n automations/.test(txt()) && /prod-api/.test(txt()));
    check('inactive keys start folded away', $('[data-act="toggle"][data-val="inactive"]').getAttribute('aria-expanded') === 'false' && !$('#b-inactive'));
    await click('[data-act="toggle"][data-val="inactive"]');
    check('the arrow shows inactive keys', /Disabled/.test($('#b-inactive').innerText) && /Expired/.test($('#b-inactive').innerText));
  `))
  report(drive('dark,many,tab=openrouter', `
    await click('[data-act="period"][data-val="30d"]'); await wait(600);
    const box = $('#u-models .mbox');
    check('every model is listed (13), inside a box that scrolls', $$('[data-act="model"]').length === 13 && box.scrollHeight > box.clientHeight);
    check('the page has no visible scrollbar', getComputedStyle(document.documentElement).scrollbarWidth === 'none');
    box.scrollTop = 120;
    await refreshAndWait();
    check('the Models box keeps its scroll position across a refresh', $('#u-models .mbox').scrollTop > 60);
  `))
  // Setup: both accounts as equals; either key alone is enough.
  report(drive('dark,setup,agents', `
    check('agent-only users see their agents without connecting an account', enabled('claude', 'codex').every((a) => !!$('.src-row[data-val="' + a.id + '"]')) && !$('.setup'));
    await openSettings();
    check('agent-only users can open source settings', !!$('[data-set="claudeUsage"]'));
    for (const a of AGENTS) await setSource(a.usageSetting, false);
    await click('[data-act="back"]');
    check('agent-only users can reopen Settings after switching every agent off', /Every coding harness is switched off/.test(txt()) && !!$('[data-fk="settings:none"]'));
  `))
  report(drive('dark,deepseek,agents', `
    await window.orca.plugin.request('settings.set', { showDeepseek: false, claudeUsage: false });
    window.orca.emit('settings.changed', { at: Date.now() });
    await waitFor(() => !$('.src-row[data-val="claude"]') && !/DeepSeek|Claude Code/.test($('.fb-head').innerText)); await wait(RELOAD_SETTLE);
    check('external settings changes hide the account and agent immediately', !$('.src-row[data-val="claude"]') && !/DeepSeek|Claude Code/.test($('.fb-head').innerText));
    await tab('omp');
    check('hidden account names do not appear in agent overlap notes', !/DeepSeek/.test($('#tabpanel').innerText));
  `))
  report(drive('dark,setup', `
    check('setup offers OpenRouter and DeepSeek side by side, each with its own form', !!$('#mgmt') && !!$('#ds-key') && $$('.setup .connect').length === Object.keys(ACCOUNT_SWITCHES).length && !$('[role="tablist"]'));
    check('each says where the key goes', $$('.setup .connect').every((c) => /encrypted secret store/.test(c.innerText)));
    $('#ds-key').value = 'bad'; await click('[data-act="ds-save"]'); await wait(600);
    check('a rejected key shows its error and stays on setup', !!$('#ds-key') && /DeepSeek rejected this key/.test(txt()) && $('#ds-msg').getAttribute('role') === 'alert');
    $('#ds-key').value = 'sk-good-deepseek-key'; await click('[data-act="ds-save"]'); await wait(SAVE_SETTLE);
    check('a DeepSeek key alone opens Home with its balance on the first screen', $('#tabpanel').dataset.page === 'overview' && !$('[role="tablist"]') && $$('.balance-section .lbal').length === 1 && !!$('.balance-section .lbal[data-val="deepseek"]') && !$('.total-figure'));
    check('the key is shown masked, never as typed', !/sk-good-deepseek-key/.test(txt()));
  `))
  report(drive('dark,setup', `
    $('#mgmt').value = 'bad'; await click('[data-act="save-keys"]'); await wait(600);
    check('a rejected OpenRouter key shows its error', !!$('#mgmt') && /rejected/.test(txt()));
    $('#mgmt').value = 'sk-or-v1-good'; await click('[data-act="save-keys"]'); await wait(SAVE_SETTLE);
    check('an OpenRouter key alone leads to Home with its balance and no tab strip', !$('[role="tablist"]') && !!$('.balance-section .lbal[data-val="openrouter"]') && !$('.total-figure'));
  `))
  // DeepSeek alone is fully usable: no OpenRouter skeleton, no OpenRouter-only menu items.
  report(drive('dark,ds-only', `
    await wait(600);
    check('DeepSeek alone shows a usable balance on Home without a skeleton or empty card', !!$('.balance-section .lbal[data-val="deepseek"]') && !$('.total-figure') && !$('[role="tablist"]') && !$('.skel') && !$('.later'));
    check('the compact header has no repeated account spend headline', !$('.hd-headline') && !$('.hd-ctx'));
    check('the footer has a time from the DeepSeek reading', /DeepSeek (just now|\\d+ min ago|\\d+ h ago|yesterday|\\d+ d ago)/.test($('.p-foot').innerText));
    await click('[data-act="menu"]');
    check('the menu offers Settings and Top up DeepSeek, nothing OpenRouter-only', /Settings/.test($('.menu').innerText) && /Top up DeepSeek/.test($('.menu').innerText) && !/OpenRouter/.test($('.menu').innerText) && !$('.menu [data-act="export"]'));
    await click('[data-act="menu"]');
    check('Home does not show an unconnected OpenRouter placeholder', !$('.balance-section .lbal[data-val="openrouter"]'));
  `))
  report(drive('dark,ds-only,tab=openrouter', `
    check('the unconnected OpenRouter page offers a connection form inline', /Connect OpenRouter/.test(txt()) && !!$('#mgmt'));
    $('#mgmt').value = 'sk-or-v1-good'; await click('[data-act="save-keys"]'); await wait(SAVE_SETTLE);
    check('connecting it there shows its data in place', !$('#mgmt') && /Balance and spend/.test(txt()) && /API keys/.test(txt()));
    await tab('overview');
    check('Home shows both connected balances with no tab strip or provider agent row', $$('.balance-section .lbal').length === 2 && !$('[role="tab"][data-val="openrouter"]') && !$('.src-row[data-val="openrouter"]'));
    await tab('balance');
    check('both balances are in Balance, each on its own', /\$/.test($('.lbal[data-val="openrouter"]').innerText) && !!$('.lbal[data-val="deepseek"]'));
  `))
  report(drive('dark', `
    let offered = null;
    window.orca.files = { async saveAs(options) { offered = options; return { status: 'saved' }; } };
    const exp = async (kind) => { await click('[data-act="menu"]'); await click('[data-act="export"][data-val="' + kind + '"]'); await wait(700); };
    await exp('daily');
    check('the ⋯ menu exports a daily CSV through the save dialog', offered && /daily/.test(offered.suggestedName) && /spend_usd/.test(offered.data));
    check('a saved CSV reports success', /CSV saved/.test(txt()));
    await exp('models');
    check('the menu can export models', offered && /models/.test(offered.suggestedName));
    window.orca.files.saveAs = async () => ({ status: 'cancelled' });
    await exp('keys');
    check('cancelling the save dialog is not reported as success', /Export cancelled/.test(txt()) && !/CSV saved/.test(txt()));
    window.orca.files.saveAs = async () => { throw new Error('disk unavailable'); };
    await exp('daily');
    check('a save error is visible and exporting can be retried', /Couldn't export the CSV: disk unavailable\\. Try again\\./.test(txt()) && !$('[data-act="menu"]').disabled);
    await click('[data-act="menu"]');
    document.body.click(); await wait(250);
    check('clicking elsewhere closes the menu', !$('.menu'));
    document.documentElement.style.setProperty('--orca-font-sans', 'monospace');
    check('the panel follows Orca font preferences', getComputedStyle(document.body).fontFamily.includes('monospace'));
  `))
  // DeepSeek connected from its own tab, then the banner setting and budgets.
  report(drive('dark,agents,tab=deepseek', `
    check('without a DeepSeek key its tab offers to connect it, while the harness Overview still works', /Connect DeepSeek/.test(txt()) && !!$('#ds-key'));
    $('#ds-key').value = 'bad'; await click('[data-act="ds-save"]'); await wait(600);
    check('a rejected DeepSeek key shows its error', /DeepSeek rejected this key/.test(txt()) && !!$('#ds-key'));
    $('#ds-key').value = 'sk-good-deepseek-key'; await click('[data-act="ds-save"]'); await wait(SAVE_SETTLE);
    await click('[data-act="period"][data-val="7d"]');
    check('a good key turns the tab into the DeepSeek view, no trip to Settings', !$('#ds-key') && /Balance and spend/.test(txt()) && !!$('.ds-bars') && !!$('.ds-spark') && /From DeepSeek/.test(txt()) && /Worked out here/.test(txt()));
    check('it keeps the honest note that DeepSeek only reports its balance', /only reports your balance/.test(txt()));
    check('it is a full view, not a collapsible card', !$('[data-act="toggle"][data-val="ds"]') && $$('.tabpanel > .ucard').length >= 4);
    await tab('overview');
    check('Overview now has a line per agent and no provider line', $$('.src-row').length >= 1 && !$('.src-row[data-val="openrouter"]') && !$('.src-row[data-val="deepseek"]') && !$('.hd-headline'));
    await openSettings();
    check('Settings lists both accounts the same way', $$('.acct-sec').length === Object.keys(ACCOUNT_SWITCHES).length && $$('.acct-sec .badge.ok').length === Object.keys(ACCOUNT_SWITCHES).length && $$('.acct-sec [data-act$="test"]').length === Object.keys(ACCOUNT_SWITCHES).length);
    await click('[data-act="ds-test"]'); await wait(800);
    check('DeepSeek has its own Test connection', /balance updated/.test(txt()));
    await click('[data-act="ds-remove"]');
    check('disconnecting DeepSeek asks first', !!$('[data-act="ds-remove-yes"]'));
    await click('[data-act="ds-remove-yes"]'); await waitFor(() => /Not connected/.test(txt()) && !!$('[data-act="ds-add"]'));
    check('then lists it as not connected, offering to connect it again', /Not connected/.test(txt()) && !!$('[data-act="ds-add"]'));
    const style = () => $('[data-set="bannerStyle"]');
    check('the compact header omits spend while quiet banner mode remains off', !$('.fb-head .hd-headline') && !$('.banner') && !$('[data-set="bannerColor"]'));
    style().value = 'coloured'; style().dispatchEvent(new Event('change', { bubbles: true })); await wait(150);
    check('Banner: Coloured brings the banner and its colour settings below the compact header', !!$('.banner[aria-label="Spend"]') && !$('.fb-head .hd-headline') && !!$('[data-set="bannerColor"]'));
    check('with the banner the compact header keeps its lockup and controls in one row', (() => { const h = $('.fb-head').getBoundingClientRect(), l = $('.fb-head .hd-logo').getBoundingClientRect(), ctl = $('.fb-head .hd-ctl').getBoundingClientRect(); return Math.abs(l.height - 24) < 0.5 && ctl.left > l.right && ctl.right <= h.right && ctl.top >= h.top && ctl.bottom <= h.bottom; })());
    const preview = () => $$('.bn-preview');
    check('Settings shows exactly one banner preview', preview().length === 1 && preview()[0].getAttribute('aria-hidden') === 'true' && !preview()[0].querySelector('[data-fk]'));
    const top = () => $('.banner[aria-label="Spend"]').className;
    check('the banner starts purple and quiet', /\\bc-purple\\b/.test(top()) && !/\\bvivid\\b/.test(top()));
    const colour = $('[data-set="bannerColor"]');
    colour.value = 'gold'; colour.dispatchEvent(new Event('change', { bubbles: true })); await wait(150);
    check('picking a colour restyles the banner and its preview at once', /\\bc-gold\\b/.test(top()) && /\\bc-gold\\b/.test(preview()[0].className));
    await setSource('bannerVivid', true);
    await refreshAndWait();
    check('the banner choice is saved, not just shown', /\\bc-gold\\b/.test(top()) && /\\bvivid\\b/.test(top()));
    check('the banner style is the Orca setting, not a panel preference', (await window.orca.plugin.request('settings.get')).bannerStyle === 'coloured' && !('bannerStyle' in JSON.parse(localStorage.getItem('fishbone-api-usage:prefs') || '{}')));
    style().value = 'quiet'; style().dispatchEvent(new Event('change', { bubbles: true })); await wait(800);
    check('Banner: Quiet removes the banner without adding spend to the header', !$('.banner') && !$('.fb-head .hd-headline'));
    const budget = $('[data-set="monthlyBudgetUsd"]');
    check('Settings has an optional monthly budget that covers both accounts', !!budget && +budget.value === 0 && /both accounts/.test(budget.closest('.srow').innerText));
    budget.value = '100'; budget.dispatchEvent(new Event('change', { bubbles: true })); await wait(900);
    await click('[data-act="back"]'); await tab('overview'); await wait(600);
    check('saving a monthly budget shows its meter on Overview', !!$('[aria-label="Monthly budget used"]') && /Budget \\$100.00/.test(txt()));
    await openSettings();
    const input = $('[data-set="monthlyBudgetUsd"]');
    input.value = '0'; input.dispatchEvent(new Event('change', { bubbles: true })); await wait(900);
    await click('[data-act="back"]'); await wait(600);
    check('setting it to zero hides the meter', !$('[aria-label="Monthly budget used"]'));
  `))
  // Claude Code and Codex: switched on in Settings, and never added to the account totals while off.
  report(drive('dark,tab=claude,deepseek', `
    check('an old saved route for a switched-off agent safely falls back to Overview', AGENTS.filter((a) => a.kind === 'priced').every((a) => !$('.src-row[data-val="' + a.id + '"]')) && $('#tabpanel').dataset.page === 'overview');
    check('and no card, no line in the total, no name in the header', AGENTS.filter((a) => a.kind === 'priced').every((a) => !$('.src-row[data-val="' + a.id + '"]')) && !/Claude/.test(txt()));
    await openSettings();
    check('Settings has a switch for each priced agent, both off, and none for the limits', AGENTS.filter((a) => a.kind === 'priced').every((a) => { const s = $('[data-set="' + a.usageSetting + '"]'); return !!s && !s.checked; }) && !$('[data-set="claudeLimits"]'));
    await setSource('claudeUsage', true);
    await click('[data-act="back"]');
    check('turning Claude Code on gives it an Overview row route', !!$('.src-row[data-val="claude"]') && !$('.src-row[data-val="codex"]'));
    await tab('claude');
    check('the agent detail has no switch of its own: Settings is the one place', !$('[data-act="agents-on"]'));
    $('[data-disclosure="agent:claude:limits"] summary').click(); await wait(80);
    const claude = $('#h-ag-claude').closest('section').innerText;
    check('the agent detail avoids a duplicate title row and keeps its estimate mark', !$('.ag-title') && getComputedStyle($('#h-ag-claude')).position === 'absolute' && !!$('.ag-meta .badge'));
    check("Claude's limits are Anthropic's own report: percent used, no offer and no extra switch", (claude.match(/% used/g) || []).length >= 2 && /reported by Claude/.test(claude) && !/real limits/i.test(claude));
    check('its costs are marked as estimates and its models listed', /≈\\$/.test(claude) && /estimate/i.test(claude) && $$('.ag-sec .ag-models').length === 1 && /claude-opus-5-5/.test(claude));
    await openSettings();
    await setSource('codexUsage', true);
    await click('[data-act="back"]');
    await tab('codex');
    $('[data-disclosure="agent:codex:limits"] summary').click(); await wait(80);
    const codex = $('#h-ag-codex').closest('section').innerText;
    check("Codex's limits are reported by Codex, with a percent", (codex.match(/% used/g) || []).length >= 2 && /reported by Codex/.test(codex) && /gpt-6.1-sol/.test(codex) && /≈\\$/.test(codex));
    await nav('overview');
    const everything = $('#h-all') && $('#h-all').closest('section');
    check('the Overview has one line for each agent that is on', enabled('claude', 'codex').every((a) => !!$('.src-row[data-val="' + a.id + '"]')) && $$('.src-row').length === enabled('claude', 'codex').length);
    check('the compact header does not repeat the Agent usage spend', !$('.hd-headline') && !!everything.querySelector('.total-figure .v'));
    check('the estimate total is marked approximate, one line each, with provider accounts kept out', !!everything && /Agent usage/.test(everything.innerText) && /Estimated API prices/.test(everything.innerText) && /^≈\\$/.test(everything.querySelector('.total-figure .v').innerText) && $$('.srcs li').length === enabled('claude', 'codex').length && /Claude Code/.test(everything.innerText) && /Codex/.test(everything.innerText));
    $('.src-row[data-val="claude"]').click(); await wait(300);
    check('an agent line on Overview opens its detail page', $('#tabpanel').dataset.page === 'claude');
    await openSettings();
    check('both switches are on now', AGENTS.filter((a) => a.kind === 'priced').every((a) => $('[data-set="' + a.usageSetting + '"]').checked));
    await setSource('claudeUsage', false);
    await click('[data-act="back"]');
    check('turning Claude Code off removes its row route and leaves Codex on Overview', $('#tabpanel').dataset.page === 'overview' && !$('.src-row[data-val="claude"]') && !!$('.src-row[data-val="codex"]'));
    check('and out of the total', !/Claude Code/.test($('#h-all').closest('section').innerText));
  `))
  // The Show switches: every source can be switched off, and off means gone from the panel and from every total.
  report(drive('dark,agents,deepseek', `
    await openSettings();
    const keys = ALL_SWITCH_KEYS;
    check('Settings has one switch for each account and agent, in a group of their own, all on', keys.every((k) => !!$('[data-set="' + k + '"]') && $('[data-set="' + k + '"]').checked) && /Show in the panel/.test(txt()));
    check('each switch is a labelled switch, and the source has its logo', keys.every((k) => $('[data-set="' + k + '"]').getAttribute('role') === 'switch' && /^Show /.test($('[data-set="' + k + '"]').getAttribute('aria-label'))) && $$('.src-t .prov-av svg').length === keys.length);
    check('the Claude switch keeps its short Keychain disclosure', /Keychain/.test($('[data-set="claudeUsage"]').closest('.srow').innerText));
    await setSource('showDeepseek', false);
    check('the switch for DeepSeek stays off and says Saved', !$('[data-set="showDeepseek"]').checked && /Saved/.test($('#set-saved').innerText));
    check('its key stays: Settings still lists the account as connected', /Test connection/.test(txt()) && /Connected/.test(txt()));
    await click('[data-act="back"]');
    check('DeepSeek is gone from the harness total without a repeated header name', !/DeepSeek/.test($('.fb-head').innerText) && !/DeepSeek/.test($('#h-all').closest('section').innerText) && $$('.srcs li').length === AGENTS.length);
    check('and nothing else on the panel mentions it', !/DeepSeek/.test($('#tabpanel').innerText));
    await click('[data-act="menu"]'); check('and the ⋯ menu no longer offers to top it up', !/Top up DeepSeek/.test($('.menu').innerText)); await click('.menu [data-act="settings"]'); await waitFor(() => !!$('[data-act="back"]'));
    for (const a of AGENTS.filter((x) => x.kind !== 'priced')) await setSource(a.usageSetting, false);
    await click('[data-act="back"]');
    check('agents go the same way: their row and line leave the harness total', AGENTS.filter((x) => x.kind !== 'priced').every((a) => !$('.src-row[data-val="' + a.id + '"]')) && $$('.srcs li').length === AGENTS.filter((x) => x.kind === 'priced').length);
    await tab('balance');
    check('and DeepSeek is gone from Balance too', !$('.lbal[data-val="deepseek"]') && !/DeepSeek/.test($('#tabpanel').innerText));
    await tab('openrouter');
    await openSettings();
    await setSource('showOpenrouter', false);
    await click('[data-act="back"]');
    check('switching off the account page you are on drops you on Overview', $('#tabpanel').dataset.page === 'overview' && !$('.page-head'));
    check('OpenRouter is out of the harness total too, leaving Claude Code and Codex', $$('.srcs li').length === AGENTS.filter((x) => x.kind === 'priced').length && !/OpenRouter/.test($('#tabpanel').innerText));
    await openSettings();
    for (const a of AGENTS.filter((x) => x.kind === 'priced')) await setSource(a.usageSetting, false);
    await click('[data-act="back"]');
    check('with every coding harness off the panel says so and offers Settings', /Every coding harness is switched off/.test(txt()) && !!$('[data-act="settings"][data-fk="settings:none"]') && !$('.src-row'));
    await click('[data-act="settings"][data-fk="settings:none"]'); await wait(300);
    await setSource('showOpenrouter', true);
    await click('[data-act="back"]');
    await tab('balance');
    check('switching an account back on brings its balance back to Balance', !!$('.lbal[data-val="openrouter"]'));
  `))
  report(drive('dark,deepseek', `
    check('T03 all agents off leaves no total, amount or agent row', !$('#h-all') && !$('.total-figure') && !$('.src-row'));
  `));
  // Zero and partially unpriced values remain distinct in the visible Overview amount.
  report(drive('dark,agents-zero', `
    const codex = $('.src-row[data-val="codex"]');
    check('zero use remains a visible $0.00 amount', !!codex && codex.querySelector('.d').innerText === '$0.00');
  `));
  report(drive('dark,antigravity', `
    check('T03 tokens-only total shows tokens instead of zero dollars', /tokens/.test($('.total-figure .v').innerText) && !/\\$/.test($('.total-figure .v').innerText));
    $('.calc summary').click();
    check('T03 tokens-only calculation excludes provider account spend', /Provider account spend is excluded/.test($('#total-note-detail').innerText));
  `));
  report(drive('dark,claude', `
    check('T03 one enabled agent has one compact amount row', $$('.src-row').length === 1 && !!$('.src-row[data-val="claude"]') && $('.src-row .d').innerText.length > 0);
  `));
  report(drive('dark,deepseek,agents', `
    const total = $('#h-all').closest('section').querySelector('.total-figure');
    check('T03 mixed estimate and recorded total is visibly approximate', /^≈\\$/.test(total.querySelector('.v').innerText) && /Estimated and recorded costs/.test(total.innerText));
  `));
  // T03 focused synthetic overview checks: accessible rows, keyboard-ready disclosure, and all five fixture periods.
  report(drive('dark,deepseek,agents', `
    const section = () => $('#h-all').closest('section');
    const rows = () => $$('.src-row');
    check('T03 rows announce amount, period, provenance and tokens, with a focusable details disclosure', rows().length === AGENTS.length && rows().every((r) => /today, /.test(r.getAttribute('aria-label')) && /tokens\. Details$/.test(r.getAttribute('aria-label')) && !!r.querySelector('.ag-ic svg') && !!r.querySelector('.d').innerText) && $('.calc summary').tabIndex === 0 && !$('.calc').open);
    const summary = $('.calc summary'); summary.focus(); summary.click();
    check('T03 calculation disclosure opens with estimate, provider exclusion and UTC details', $('.calc').open && /API list prices/.test($('#total-note-detail').innerText) && /not counted twice/.test($('#total-note-detail').innerText) && /Days follow UTC/.test($('#total-note-detail').innerText));
    const num = (t) => { const m = String(t).match(/[$¥]([0-9][0-9,]*(?:\\.[0-9]+)?)/); return m ? +m[1].replace(/,/g, '') : 0; };
    const sumMatchesRows = () => Math.abs(rows().reduce((n, r) => n + num(r.querySelector('.d').innerText), 0) - num(section().querySelector('.total-figure .v').innerText)) < 0.05 + rows().length * 0.01;
    const periods = [['today', 'today'], ['7d', 'last 7 days'], ['30d', 'last 30 days'], ['month', 'this month'], ['all', 'all time']];
    for (const [id, spoken] of periods) {
      await click('[data-act="period"][data-val="' + id + '"]');
      check('T03 period ' + id + ' matches its visible agent amounts', $('[data-act="period"][data-val="' + id + '"]').getAttribute('aria-checked') === 'true' && rows().every((r) => r.getAttribute('aria-label').includes(spoken)) && sumMatchesRows());
    }
    check('T03 period choices remain available by keyboard and there is no account row', $$('.pbar [role="radio"]').length === 5 && !$('.src-row[data-val="openrouter"]') && !$('.src-row[data-val="deepseek"]'));
  `));
  // The period: Today, 7D, 30D and All feed every source's figure and the total, and each details page has them all.
  report(drive('dark,agents,deepseek', `
    const radios = () => $$('.pbar [role="radio"]');
    check('the Overview opens with one period control: Today, 7D, 30D, This month, All, Today chosen', radios().map((r) => r.innerText).join() === 'Today,7D,30D,This month,All' && radios()[0].getAttribute('aria-checked') === 'true' && radios().filter((r) => r.tabIndex === 0).length === 1);
    const num = (t) => { const m = String(t).match(/[$¥]([0-9][0-9,]*(?:\\.[0-9]+)?)/); return m ? +m[1].replace(/,/g, '') : 0; };
    const lines = () => $$('.srcs li').map((li) => num(li.querySelector('.d').innerText));
    const total = () => num($('#h-all').closest('section').querySelector('.total-figure .v').innerText);
    const sumMatchesRows = () => Math.abs(lines().reduce((a, b) => a + b, 0) - total()) < 0.05 + lines().length * 0.01;
    // The one retained numeric spot-check in this drive: Today total = sum of lines. Its unit twin is
    // agent-insights.test.ts 'daily rows are sparse, ordered and add up to the all-retained totals'
    // (and 'the five ranges include today and stop exactly at their boundaries' for the period windows);
    // the 7D/month sums and the 2,810 figure that used to be re-derived here are dropped on that proof.
    check('today: the harness total is the sum of its lines (spot-check, twin in agent-insights.test.ts)', sumMatchesRows());
    check('Agent usage has one prominent figure and no repeated period label', $$('.total-figure').length === 1 && !$$('.total-figure .label').length && !/December/.test($('#h-all').closest('section').innerText));
    const today = total();
    await click('[data-act="period"][data-val="7d"]');
    check('7D: the shared control and every agent row follow', radios()[1].getAttribute('aria-checked') === 'true' && /today and 6 days before/.test($('.total-figure').innerText) && $$('.src-row').every((r) => /last 7 days/.test(r.getAttribute('aria-label'))));
    check('7D: the total grew with the longer period and matches the fixture rows', total() > today && sumMatchesRows());
    await click('[data-act="period"][data-val="30d"]');
    check('30D: Claude Code shows a 30-day dollar figure, one line per harness in AGENTS', /\\$[\\d.,]+/.test($('.src-row[data-val="claude"]').innerText) && $$('.srcs li').length === AGENTS.length);
    check('30D: every accessible agent row identifies the selected period and sums to the fixture total', $$('.src-row').every((x) => /last 30 days/i.test(x.getAttribute('aria-label'))) && sumMatchesRows());
    const d30 = total();
    await click('[data-act="period"][data-val="month"]');
    check('choosing This month leaves no fixed December figure behind', !/December/.test($('#h-all').closest('section').innerText));
    check('This month is a period of its own, and every figure follows it', radios()[3].getAttribute('aria-checked') === 'true' && /so far, UTC month/.test($('.total-figure').innerText) && $$('.src-row').every((x) => /this month/.test(x.getAttribute('aria-label'))) && sumMatchesRows());
    await click('[data-act="period"][data-val="all"]');
    check('All: from the day each agent keeps and matches the fixture rows', total() >= d30 && sumMatchesRows());
    check('All: the harness total names no provider account', !/OpenRouter/.test($('#h-all').closest('section').innerText));
    await tab('openrouter');
    check("All: OpenRouter's own detail page keeps its lower-bound mark", /≥/.test($('#tabpanel').innerText));
    await tab('claude');
    check('the Claude tab shows the chosen period only, and says since when for All', /since/.test($('#h-ag-claude').closest('section').querySelector('.quad').innerText) && !/Last 7 days|Last 30 days|Tokens, all time/.test($('#h-ag-claude').closest('section').innerText));
    const detailRows = $$('#tabpanel .quad > div');
    check('agent detail facts use aligned rows rather than a tile grid', detailRows.length > 1 && detailRows.every((r, i) => i === 0 || r.getBoundingClientRect().top > detailRows[i - 1].getBoundingClientRect().top) && Math.max(...detailRows.map((r) => r.querySelector('.v').getBoundingClientRect().right)) - Math.min(...detailRows.map((r) => r.querySelector('.v').getBoundingClientRect().right)) < 2);
    await tab('openrouter');
    const orSec = $('#h-or-sum').closest('section').innerText;
    check('the OpenRouter page shows the chosen period only, its chart and keys too', !/Last 7 days|Last 30 days|This month/.test(orSec) && /≥/.test(orSec) && /all time/.test($('#h-keys').innerText) && /since/.test($('#u-readout').innerText));
    await tab('deepseek');
    const dsSec = $('#h-ds-sum-0').closest('section').innerText;
    check('and the DeepSeek page, its figure worked out (≈) and its bars for the same period', !/Last 7 days|Last 30 days/.test(dsSec) && /since/.test(dsSec) && /≈/.test(dsSec) && /all time/.test($('#h-ds-day-0').innerText));
    await tab('overview');
    check('the choice is kept when you come back to Overview', radios()[4].getAttribute('aria-checked') === 'true');
  `))
  // OpenCode and OMP: tabs only where they are on the machine, Go limits with nothing to paste, and full agent totals.
  report(drive('dark,agents,deepseek', `
    const tabIds = $$('.src-row').map((t) => t.dataset.val).sort().join();
    // The AGENTS table asserted once against the rendered DOM: tab ids/order exactly as derived, and the
    // Overview lines are exactly the table's agents (id:name pairs as sets — line order is by spend).
    check('AGENTS table matches Overview rows (ids and names), without tabs', tabIds === AGENTS.map((a) => a.id).sort().join() && !$('[role="tablist"]') && $$('.src-row').length === AGENTS.length && $$('.src-row').map((r) => r.dataset.val + ':' + r.querySelector('.n').textContent.trim()).sort().join('|') === AGENTS.map((a) => a.id + ':' + a.name).sort().join('|') && !$('.src-head') && !$('.src-row .t') && !$('.src-row .m'));
    const everything = $('#h-all').closest('section');
    check('Antigravity shows its token count and unit while unpriced use stays separate from zero dollars', /\\d[\\d.,]*[KMB]? tokens/.test($('.src-row[data-val="antigravity"]').innerText) && /tokens only, no public price/.test($('.src-row[data-val="antigravity"]').getAttribute('aria-label')) && !/\\$0\\.00/.test($('.src-row[data-val="antigravity"]').innerText));
    check('the Agent usage total names no provider account', !!everything && !/OpenRouter/.test(everything.innerText) && !/DeepSeek/.test(everything.innerText));
    const omp = [...$$('.srcs li')].find((li) => /OMP/.test(li.innerText)).innerText;
    check('OMP counts everything it spent, including what went through the two accounts', /\\$[\\d.,]+/.test(omp));
    const pi = $('.src-row[data-val="pi"]').innerText + ' ' + $('.src-row[data-val="pi"]').getAttribute('aria-label');
    check('Pi is a separate recorded harness, not marked as an API-price estimate', /\\$[\\d.,]+/.test(pi) && !/≈/.test(pi) && /recorded/.test(pi));
    await tab('opencode');
    $('[data-disclosure="agent:opencode:limits"] summary').click(); await wait(80);
    check('the OpenCode tab shows its Go meters, with nothing to paste or disconnect', /% used/.test(txt()) && !$('input[type="password"]') && !/Disconnect|API key/.test(txt()));
    const go = $('[data-disclosure="agent:opencode:limits"]').innerText;
    check('OpenCode shows all fixture percentages and reset windows after expansion', ['18% used', '46% used', '31% used', 'Monthly'].every((v) => go.includes(v)) && (go.match(/resets in/g) || []).length === 3);
    await openSettings();
    check('Settings has a switch for every reported-cost harness', AGENTS.filter((a) => a.kind === 'reported').every((a) => !!$('[data-set="' + a.usageSetting + '"]')));
  `))
  // Errors and stale data: alerts with Try again, cached data never blank.
  report(drive('dark,offline,deepseek', `
    check("OpenRouter's error stays on its balance row, not the header", /Could not read/.test($('.balance-section .lbal[data-val="openrouter"]').innerText) && !$('.hd-headline'));
    check('Home still shows the healthy DeepSeek balance', !!$('.balance-section .lbal[data-val="deepseek"]') && !/Could not read/.test($('.balance-section .lbal[data-val="deepseek"]').innerText));
    await tab('deepseek');
    check('DeepSeek detail still shows its data', /\\$12\\.50/.test($('#tabpanel').innerText) && /Can make calls/.test($('#tabpanel').innerText));
    await tab('balance');
    check('the Balance compatibility page still shows the OpenRouter read failure', /Could not read/.test($('.lbal[data-val="openrouter"]').innerText) && !$('[role="tab"]'));
  `))
  report(drive('dark,stale,tab=openrouter', `
    const n = $('.notice.warn');
    check('stale OpenRouter data shows a warning with the cached data under it', !!n && /Showing cached data/.test(n.innerText) && /Try again/.test(n.innerText) && !!$('.chart'));
  `, { period: '30d' }))
  report(drive('dark,ds-only,ds-waiting,tab=deepseek', `
    check('a DeepSeek key with no reading yet waits, with Read it now', /Waiting for the first balance reading/.test(txt()) && !!$('[data-act="ds-retry"]') && !$('.skel'));
  `))
  report(drive('dark,deepseek', `
    const rules = [...document.styleSheets].flatMap((s) => [...s.cssRules]);
    const flat = (r) => [...(r.selectorText ? [r] : []), ...(r.cssRules ? [...r.cssRules].flatMap(flat) : [])];
    const all = rules.flatMap(flat);
    check('focus rings use the system Highlight colour', all.some((r) => r.selectorText === ':focus-visible' && /highlight/i.test(r.style.outline)));
    const reduced = rules.filter((r) => r.media && /prefers-reduced-motion: reduce/.test(r.media.mediaText)).flatMap(flat);
    check('reduced motion shows the delayed skeleton at once instead of leaving it faded out', reduced.some((r) => r.selectorText === '.later' && r.style.opacity === '1'));
    check('navigation exposes named pages without obsolete tab roles', !$('[role="tablist"]') && !$('[role="tab"]') && !!$('#page-title'));
  `))
  report(drive('dark,tab=openrouter,agents', `
    await wait(INITIAL_SETTLE);
    await click('[data-act="period"][data-val="30d"]'); await wait(600);
    check('Keys groups spend by agent', !!$('.abar') && /Claude Code/.test($('.alist').innerText) && /Not labelled/.test($('.alist').innerText));
    const row = $$('.kitem').find((li) => /laptop-cli/.test(li.innerText));
    check('a labelled key shows its agent', /Codex/.test(row.querySelector('.kmeta').innerText));
    row.querySelector('[data-act="key"]').click(); await wait(150);
    const inp = $('[data-agent]');
    check('a key opens with a Used by field holding its label', !!inp && inp.value === 'Codex');
    inp.value = 'Cursor'; inp.dispatchEvent(new Event('change', { bubbles: true })); await wait(700);
    check('changing it moves the key to the new agent', /Cursor/.test($('.alist').innerText) && !/Codex/.test($('.alist').innerText));
    const inp2 = $('[data-agent]');
    inp2.value = ''; inp2.dispatchEvent(new Event('change', { bubbles: true })); await wait(700);
    check('clearing it makes the key unlabelled again', !/Cursor/.test($('.alist').innerText));
  `))
  // Balance: reported plans, separate balances, no invented percentages and no sums.
  report(drive('dark,deepseek,agents', `
    await tab('balance');
    const planSec = $('#h-left-plans').closest('section'), balSec = $('#h-left-bals').closest('section');
    check('Balance is its own detail page, with Plans and Balances kept apart', !!planSec && !!balSec && planSec !== balSec && /reported limits and resets/.test(planSec.innerText) && /each account on its own/.test(balSec.innerText));
    const disclosure = $('[data-fk="plan-limits"]');
    check('Plan limits start collapsed with a count and no visible reset countdowns', !!disclosure && disclosure.getAttribute('aria-expanded') === 'false' && disclosure.querySelector('.count').textContent === '3' && $('#plan-limits-body').hidden);
    disclosure.focus(); await click('[data-fk="plan-limits"]');
    check('expanding shows reported remaining percentages and exact reset details', $('[data-fk="plan-limits"]').getAttribute('aria-expanded') === 'true' && /59% left/.test($('#plan-limits-body').innerText) && /resets in/.test($('#plan-limits-body').innerText));
    await refreshAndWait();
    check('open Plan limits and its keyboard focus survive refresh', $('[data-fk="plan-limits"]').getAttribute('aria-expanded') === 'true' && document.activeElement === $('[data-fk="plan-limits"]'));
    await click('[data-fk="plan-limits"]');
    check('collapsing hides routine countdowns', $('[data-fk="plan-limits"]').getAttribute('aria-expanded') === 'false' && $('#plan-limits-body').hidden);
    // Percent-left rendering fact for every limits agent, plus the one retained spot-check: 59% left is
    // Claude's 5-hour window inverted (100 - used) by the panel, which no unit test covers — the used
    // percents themselves are proven in claude-limits/agents/opencode-go tests cited at the Views list.
    await click('[data-fk="plan-limits"]');
    check('reported windows show percent left, never used, and when they reset', ($('#plan-limits-body').innerText.match(/% left/g) || []).length >= AGENTS.filter((a) => a.limits).length && /59% left/.test($('#plan-limits-body').innerText) && /resets in/.test($('#plan-limits-body').innerText) && !/% used/.test($('#plan-limits-body').innerText));
    check('balances are listed one by one, without a combined total', /\\$33\\.34/.test(balSec.innerText) && /\\$12\\.50/.test(balSec.innerText) && !/total/i.test(balSec.innerText) && !$('.total-figure'));
    check('every plan and balance opens its source details page', !!$('.lbal[data-val="openrouter"]') && !!$('.lhead[data-val="claude"]') && !!$('[data-val="deepseek"].lbal'));
    await click('.lbal[data-val="openrouter"]'); await wait(300);
    check('a Balance row opens the named OpenRouter detail page', /Token mix/.test(txt()) && $('#tabpanel').dataset.page === 'openrouter' && $('#page-title').innerText === 'OpenRouter');
    await tab('balance');
    await click('.lbal[data-val="deepseek"][data-fk="balance:deepseek:USD"]');
    check('a DeepSeek currency row opens DeepSeek details, under Balance', /Can make calls/.test(txt()) && /Balance and spend/.test(txt()) && $('#tabpanel').dataset.page === 'deepseek');
    await tab('balance');
    await window.orca.plugin.request('settings.set', { claudeUsage: false });
    window.orca.emit('settings.changed', { at: Date.now() });
    await waitFor(() => !!$('#h-left-plans') && !/Claude Code/.test($('#h-left-plans').closest('section').innerText)); await wait(RELOAD_SETTLE);
    check('switching a source off removes its plan and its row', !/Claude Code/.test($('#h-left-plans').closest('section').innerText) && !!$('#h-left-bals'));
  `))
  report(drive('dark,claude-limits-error', `
    await wait(INITIAL_SETTLE); await tab('balance');
    const block = $('.lplan');
    check('an inferred window is labelled Not reported and gets no percentage or meter', !!block && /Not reported/.test(block.innerText) && !/% left/.test(block.innerText) && !block.querySelector('.meter[role="meter"]') && /no exact percentage/.test(block.innerText) && /resets in/.test(block.innerText));
  `))
  report(drive('dark,deepseek,agents', `
    await window.orca.plugin.request('settings.set', { monthlyBudgetUsd: 1000 });
    window.orca.emit('settings.changed', { at: Date.now() }); await wait(SETTINGS_SETTLE);
    await tab('overview');
    const warnings = $$('.attn').map((x) => x.innerText).join(' ');
    check('budget alerts still count accounts only: a $1000 budget ignores far larger harness estimates', !/budget/i.test(warnings) && $$('.src-row').some((r) => /estimate|recorded/.test(r.getAttribute('aria-label'))));
  `))
  // Pi and Antigravity: one skeleton drive per agent, table-driven; what differs is keyed by a.kind
  // (tokens-only shows tokens and adds no dollars — Codex rides along so the total can be compared;
  // reported shows a recorded dollar amount, exact figure proven in agent-insights.test.ts). The other
  // agents' on/off behaviour is already exercised by the switch drives above.
  for (const a of [agentById.pi, agentById.antigravity]) {
    const kindChecks = a.kind === 'tokens-only' ? `
    check('its line shows tokens where the others show dollars, and no share of the dollar total', /tokens/.test(row.querySelector('.d').innerText) && !/\\$/.test(row.innerText) && !row.querySelector('.pct, .m') && /tokens only, no public price/.test(row.getAttribute('aria-label')));
    const num = (t) => { const m = String(t).match(/\\$([0-9][0-9,]*(?:\\.[0-9]+)?)/); return m ? +m[1].replace(/,/g, '') : 0; };
    check('the dollar total is the other agents alone, with no + for Antigravity', num($('.total-figure .v').innerText) === num($('.src-row[data-val="codex"] .d').innerText) && !/\\+/.test($('.total-figure .v').innerText));
  ` : `
    const card = row.innerText + ' ' + row.getAttribute('aria-label');
    check('${a.name} records its cost, so its line does not call it an estimate', /\\$[\\d.,]+/.test(card) && !/≈/.test(card) && /recorded/i.test(card));
  `;
    report(drive(a.kind === 'tokens-only' ? `dark,codex,${a.id}` : `dark,${a.id}`, `
    await wait(INITIAL_SETTLE);
    const self = agentById['${a.id}'];
    const row = $('.src-row[data-val="${a.id}"]');
    check('${a.name} gets one line on the Overview and a row route', !!row && row.dataset.act === 'tab' && row.dataset.val === '${a.id}');
    ${kindChecks}
    await openSettings();
    const sw = $('[data-set="${a.usageSetting}"]');
    check('Settings has a switch for ${a.name}${a.kind === 'tokens-only' ? ' that says it is tokens only' : ' of its own'}, on', !!sw && sw.checked && (self.kind === 'tokens-only' ? /Tokens only/.test(sw.closest('.srow').innerText) : true));
    await setSource('${a.usageSetting}', false);
    await click('[data-act="back"]');
    check('turning ${a.name} off removes its route and line', !$('.src-row[data-val="${a.id}"]'));
  `))
  }

  // Agent detail: the shared period control drives the trend and model range, with zero-filled days and
  // an honest note where retained history starts.
  report(drive('dark,agents,tab=claude', `
    await wait(INITIAL_SETTLE);
    const sec = () => $('#h-ag-claude').closest('section');
    const tag = (re) => [...sec().querySelectorAll('.kvl-h')].find((h) => re.test(h.innerText)).querySelector('.kvl-tag').innerText;
    check('agent detail offers the same period control', $$('.pbar [data-act="period"]').length === 5 && /Spend period/.test($('.pbar').innerText));
    check('on Today the models say Today, and a single day is not drawn as a trend', tag(/Models/) === 'Today' && !sec().querySelector('.ds-bars'));
    await click('[data-act="period"][data-val="7d"]'); await wait(250);
    check('choosing 7D relabels both the trend and the models, never claiming 30 days', tag(/Models/) === '7 days' && /7 days/.test(tag(/Spend per/)) && !/30 days/.test(tag(/Models/) + tag(/Spend per/)));
    check('the 7D trend has one zero-fillable bar per day', sec().querySelectorAll('.ds-bars i').length === 7);
    await click('[data-act="period"][data-val="30d"]'); await wait(250);
    check('choosing 30D relabels the trend and model breakdown', tag(/Models/) === '30 days' && /30 days/.test(tag(/Spend per/)));
    await click('[data-act="period"][data-val="month"]'); await wait(250);
    check('choosing This month relabels the trend and model breakdown', tag(/Models/) === 'This month' && /This month/.test(tag(/Spend per/)));
    await click('[data-act="period"][data-val="all"]'); await wait(250);
    check('All time names where retained history begins', /All time/.test(tag(/Spend per/)) && /History begins/.test(sec().innerText));
    await tab('overview');
    check('the detail period is the same choice as Overview', $('.pbar [data-act="period"][data-val="all"]').getAttribute('aria-checked') === 'true');
  `))
  // Agent detail disclosures: keyboard-native summaries, no empty sections, and open state survives refresh.
  for (const a of AGENTS) {
    report(drive(`dark,${a.id},tab=${a.id}`, `
    await wait(INITIAL_SETTLE);
    const sec = () => $('#h-ag-${a.id}').closest('section');
    const calc = () => $('[data-disclosure="agent:${a.id}:calculation"]');
    check('${a.name} calculation notes are available in a collapsed native disclosure', !!calc() && !calc().open && calc().querySelector('summary').tagName === 'SUMMARY' && calc().querySelector('summary').tabIndex === 0);
    check('${a.name} has no empty model disclosure', ![...sec().querySelectorAll('details')].some((d) => /^Models$/.test(d.querySelector('summary')?.innerText.trim() || '')));
    ${a.limits ? `check('${a.name} plan limits are on demand', !!$('[data-disclosure="agent:${a.id}:limits"]') && !$('[data-disclosure="agent:${a.id}:limits"]').open);` : `check('${a.name} has no invented plan limit section', !$('[data-disclosure="agent:${a.id}:limits"]'));`}
    const limits = $('[data-disclosure="agent:${a.id}:limits"]');
    if (limits) { limits.querySelector('summary').click(); await wait(100); check('${a.name} limit details retain their reset information', /resets in/.test(limits.innerText)${a.id === 'claude' ? ` && /reported/.test(limits.innerText) && /≈\\$/.test(limits.innerText)` : ''}${a.id === 'opencode' ? ` && /Monthly/.test(limits.innerText)` : ''}); }
    const token = $('[data-disclosure="agent:${a.id}:tokens"]');
    check('${a.name} exposes token breakdown only with token rows', !token || (!!token.querySelector('.ag-models li') && !token.open));
    if (token) { token.querySelector('summary').click(); await wait(100); check('${a.name} token breakdown opens on demand', token.open); }
    calc().querySelector('summary').click(); await wait(100);
    check('${a.name} explains its local calculation and privacy', calc().open && /never message text/.test(calc().innerText)${a.id === 'antigravity' ? ` && /no public price/.test(calc().innerText)` : ''});
    window.orca.emit('agents.changed', {}); await wait(1800);
    check('${a.name} keeps open disclosures through a refreshed render', !!calc() && calc().open && (!token || $('[data-disclosure="agent:${a.id}:tokens"]').open) && (!limits || $('[data-disclosure="agent:${a.id}:limits"]').open));
  `))
  }
  // Current balances use one compact, focusable row per connected visible account/currency.
  report(drive('dark,tab=balance', `
    await wait(INITIAL_SETTLE);
    const row = $('.lbal[data-val="openrouter"]');
    check('OpenRouter alone has one compact clickable row with amount and currency: ' + JSON.stringify({ count: $$('.lbal').length, text: row && row.innerText, height: row && row.offsetHeight }), $$('.lbal').length === 1 && !!row && /\\$[\\d,]+\\.\\d{2}/.test(row.innerText) && /USD/.test(row.innerText) && row.offsetHeight <= 48);
    row.focus();
    check('OpenRouter row is keyboard-focusable with a visible focus outline', document.activeElement === row && row.tagName === 'BUTTON' && row.type === 'button' && row.dataset.fk === 'balance:openrouter' && getComputedStyle(row).outlineStyle !== 'none');
    const before = row.innerText;
    await tab('openrouter');
    await click('[data-act="period"][data-val="all"]');
    await tab('balance');
    check('changing Today to All leaves the available balance unchanged', $('.lbal[data-val="openrouter"]').innerText === before);
  `))
  report(drive('light,ds-only,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('DeepSeek alone has one row and no OpenRouter placeholder', $$('.lbal').length === 1 && !!$('.lbal[data-val="deepseek"]') && !$('.lbal[data-val="openrouter"]'));
    check('light theme keeps the amount and currency readable', getComputedStyle($('.lbal .lval')).color !== '' && getComputedStyle($('.lbal .lcurrency')).color !== '');
  `))
  report(drive('dark,deepseek,ds-both,tab=balance', `
    await wait(INITIAL_SETTLE);
    const rows = $$('.lbal[data-val="deepseek"]');
    check('multi-currency DeepSeek balances are two separate rows with currency in their names', rows.length === 2 && /USD/.test(rows[0].getAttribute('aria-label')) && /CNY/.test(rows[1].getAttribute('aria-label')));
    check('each row has its own focus key', new Set(rows.map((r) => r.dataset.fk)).size === 2 && rows.every((r) => r.tagName === 'BUTTON' && r.tabIndex === 0));
    check('each amount stays paired with its own currency and provider: ' + JSON.stringify(rows.map((r) => r.innerText)), rows[0].innerText.includes('$12.50') && rows[0].innerText.includes('USD') && rows[1].innerText.includes('¥80.00') && rows[1].innerText.includes('CNY'));
  `))
  report(drive('dark,zero,ds-zero,deepseek,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('a real zero is rendered as zero for both providers, not as unknown: ' + JSON.stringify($$('.lbal').map((r) => r.innerText)), $('.lbal[data-val="openrouter"]').innerText.includes('$0.00') && $('.lbal[data-val="deepseek"]').innerText.includes('$0.00') && !($('.lbal[data-val="openrouter"]').innerText + $('.lbal[data-val="deepseek"]').innerText).includes('—'));
  `))
  report(drive('dark,long,ds-long,deepseek,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('long balances retain full precision and remain inside the compact rows: ' + JSON.stringify($$('.lbal').map((r) => ({ text: r.innerText, w: r.scrollWidth, cw: r.clientWidth }))), $('.lbal[data-val="openrouter"]').innerText.includes('$123,456,789.01') && $('.lbal[data-val="deepseek"]').innerText.includes('$9,876,543.21') && [...$$('.lbal')].every((r) => r.scrollWidth <= r.clientWidth + 1));
  `))
  report(drive('dark,stale,ds-stale,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('cached provider balances remain visible with an offline mark and observation time: ' + JSON.stringify($$('.lbal').map((r) => r.innerText)), $$('.lbal').every((r) => r.innerText.includes('Offline · read ') && r.innerText.includes(',')));
  `))
  report(drive('dark,revoked,ds-rejected,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('rejected keys are distinct from unknown balance values: ' + JSON.stringify($$('.lbal').map((r) => r.innerText)), $('.lbal[data-val="openrouter"]').innerText.includes('Key rejected') && $('.lbal[data-val="deepseek"]').innerText.includes('Key rejected') && $('.lbal[data-val="openrouter"]').innerText.includes('—') && $('.lbal[data-val="deepseek"]').innerText.includes('$12.50'));
  `))
  report(drive('dark,offline,ds-error,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('failed first reads show unknown values without inventing a zero', $$('.lbal').length === 2 && $$('.lbal').every((r) => /Could not read/.test(r.innerText) && /—/.test(r.innerText) && !/\$0\.00/.test(r.innerText)));
  `))
  report(drive('dark,row-loading,deepseek,tab=balance', `
    await wait(150);
    check('loading provider reads have an explicit loading state and unknown amount: ' + JSON.stringify($$('.lbal').map((r) => r.innerText)), $$('.lbal').length === 2 && $$('.lbal').every((r) => /Loading|Reading/.test(r.innerText) && /—/.test(r.innerText)));
  `))
  report(drive('dark,setup,omp,tab=balance', `
    await wait(INITIAL_SETTLE);
    check('when harnesses are already on but report no limits, the empty Balance does not tell you to turn a source on', /No plan limits or balances yet/.test(txt()) && !/Turn a source on/.test(txt()) && !$('.lplan') && !$('.lbal'));
  `))
} catch (e) {
  fail(`behaviour run: ${e.message}`)
}

// ---- 5. narrow and wide layouts: nothing wider than the panel at Orca's widths ----
section('Widths')
{
  const frame = (w, hash, prefs) => {
    const f = join(tmp, `width-${w}-${hash.replace(/\W+/g, '-')}${prefs ? '-prefs' : ''}.html`)
    const panelFile = prefs ? seeded(prefs) : panelPath
    writeFileSync(f, `<!doctype html><html><body style="margin:0"><iframe id="f" style="width:${w}px;height:1400px;border:0" src="${pathToFileURL(panelFile).href}#${hash}"></iframe>
      <script>setTimeout(() => { try { const d = document.getElementById('f').contentDocument; const over = [...d.querySelectorAll('#app *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > ${w} + 1; }).map((el) => el.className || el.tagName).slice(0, 5); const two = getComputedStyle(d.querySelector('.acards') || d.body).gridTemplateColumns.split(' ').length; const names = [...d.querySelectorAll('.srcs .n')]; const clipped = names.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent); const vals = [...d.querySelectorAll('.srcs .d')].map((el) => el.getBoundingClientRect().right); const numClipped = [...d.querySelectorAll('.srcs .d')].filter((el) => el.scrollWidth > el.clientWidth + 1).length; const rowHeights = [...d.querySelectorAll('.src-row')].map((el) => el.getBoundingClientRect().height); const balRows = [...d.querySelectorAll('.lbal')].map((r) => { const value = r.querySelector('.lval'), currency = r.querySelector('.lcurrency'); return { height: r.offsetHeight, clipped: r.scrollWidth > r.clientWidth + 1, amountClipped: value.scrollWidth > value.clientWidth + 1, currencyClipped: currency.scrollWidth > currency.clientWidth + 1, amountCurrencySeparated: value.getBoundingClientRect().bottom <= currency.getBoundingClientRect().top + 1 }; }); const detailSummaries = [...d.querySelectorAll('#tabpanel details.ag-disclosure > summary')].map((el) => ({ height: el.getBoundingClientRect().height, right: el.getBoundingClientRect().right })); const agentDetail = !!d.querySelector('#tabpanel [id^="h-ag-"]'); document.body.insertAdjacentHTML('beforeend', '<pre id="__w">' + JSON.stringify({ over, two, clipped, nameCount: names.length, valCount: vals.length, valSpread: vals.length ? Math.max(...vals) - Math.min(...vals) : null, numClipped, agentDetail, detailSummaries, rowHeights, balRows, planToggle: !!d.querySelector('[data-fk="plan-limits"]'), leftPlans: d.querySelectorAll('.lplan').length, visiblePlans: [...d.querySelectorAll('.lplan')].filter((el) => el.getClientRects().length > 0).length, leftBals: d.querySelectorAll('.lbal').length, balanceY: d.querySelector('.balance-section')?.getBoundingClientRect().top, totalY: d.querySelector('.total-figure')?.getBoundingClientRect().top, firstAgentY: d.querySelector('.src-row')?.getBoundingClientRect().top, horizontalOverflow: d.documentElement.scrollWidth > ${w} || d.body.scrollWidth > ${w}, tabs: d.querySelectorAll('[role=tab], [role=tablist]').length, headerHeadline: !!d.querySelector('.fb-head .hd-headline'), page: d.querySelector('#tabpanel')?.dataset.page }) + '</pre>'); } catch (e) { document.body.insertAdjacentHTML('beforeend', '<pre id="__w">' + JSON.stringify({ error: e.message }) + '</pre>'); } }, 3000);</script></body></html>`)
    // Same one Chrome runner as dump()/drive() (budget 8000 preserved, file-access flag for the iframe);
    // the marker is the wrapper iframe, so the empty-DOM guard applies here too (it lacked one before).
    let dom
    try {
      ;({ dom } = dump(chrome, f, '', { budget: 8000, extraFlags: ['--allow-file-access-from-files'], marker: /<iframe\b[^>]*\bid="f"/ }))
    } catch (e) {
      return { error: e.message }
    }
    const m = stripScripts(dom).match(/<pre id="__w">([\s\S]*?)<\/pre>/)
    return m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')) : { error: 'no result' }
  }
  for (const w of [220, 320, 480]) {
    for (const hash of ['dark,deepseek', 'light,deepseek,tab=openrouter', 'dark,deepseek,tab=deepseek', 'light,setup', 'dark,deepseek,tab=settings', 'dark,deepseek,agents,tab=balance']) {
      if (!wanted(`Widths ${w}px ${hash}`)) continue
      const res = frame(w, hash)
      if (res.error) fail(`${w}px ${hash}: ${res.error}`)
      else res.over.length ? fail(`${w}px ${hash}: wider than the panel: ${res.over.join(', ')}`) : pass(`${w}px ${hash}: fits`)
    }
  }
  if (wanted('Widths 320px dark,deepseek') && wanted('Widths 480px dark,deepseek')) {
    const narrow = frame(320, 'dark,deepseek'), wide = frame(480, 'dark,deepseek')
    narrow.two === 1 && wide.two === 1 ? pass('account cards stay aligned in one column at narrow and wide widths') : fail(`account card columns: ${narrow.two} at 320px, ${wide.two} at 480px`)
  }
  for (const w of [320, 380, 400]) {
    for (const [hash, page] of [['dark,deepseek', 'overview'], ['light,deepseek,agents,tab=balance', 'balance'], ['dark,deepseek,agents,tab=claude', 'claude']]) {
      if (!wanted(`Navigation widths ${w}px ${hash}`)) continue
      const res = frame(w, hash)
      const problems = [
        res.error ? `render error: ${res.error}` : null,
        !res.error && res.horizontalOverflow ? 'horizontal overflow' : null,
        !res.error && res.tabs ? `${res.tabs} obsolete tab roles` : null,
        !res.error && res.headerHeadline ? 'repeated spend headline in header' : null,
        !res.error && res.page !== page ? `page ${res.page} != ${page}` : null,
      ].filter(Boolean)
      problems.length ? fail(`${w}px ${page} navigation: ${problems.join('; ')}`) : pass(`${w}px ${page} rendered: no horizontal overflow, no tab strip, no repeated header spend`)
    }
  }
  for (const theme of ['dark', 'light']) {
    if (!wanted(`First screen 380px ${theme}`)) continue
    const res = frame(380, `${theme},deepseek,agents`)
    const problems = [
      res.error ? res.error : null,
      !res.error && res.leftBals !== 2 ? `balance rows ${res.leftBals} != 2` : null,
      !res.error && !(res.balanceY < res.totalY && res.totalY < res.firstAgentY && res.firstAgentY < 760) ? `first-screen positions ${res.balanceY}, ${res.totalY}, ${res.firstAgentY}` : null,
      !res.error && (res.horizontalOverflow || res.over.length) ? 'horizontal overflow' : null,
      !res.error && res.balRows.some((r) => r.amountClipped || r.currencyClipped || !r.amountCurrencySeparated) ? `balance amount and currency overlap or clip: ${JSON.stringify(res.balRows)}` : null,
    ].filter(Boolean)
    problems.length ? fail(`380px ${theme} first screen: ${problems.join('; ')}`) : pass(`380px ${theme}: two balances, agent total and first row fit above the fold`)
  }
  for (const w of [320, 380, 400]) {
    for (const theme of ['dark', 'light']) {
      if (!wanted(`Amounts ${w}px ${theme}`)) continue
      const res = frame(w, `${theme},deepseek,agents`)
      const problems = [
        res.error ? res.error : null,
        !res.error && (res.horizontalOverflow || res.over.length || res.numClipped) ? 'sideways overflow or clipped agent amount' : null,
        !res.error && res.balRows.some((r) => r.clipped || r.amountClipped || r.currencyClipped || !r.amountCurrencySeparated) ? `balance amount and currency overlap or clip: ${JSON.stringify(res.balRows)}` : null,
      ].filter(Boolean)
      problems.length ? fail(`${w}px ${theme} amounts: ${problems.join('; ')}`) : pass(`${w}px ${theme}: provider and agent amounts fit without clipping or sideways scrolling`)
    }
  }
  for (const [w, theme] of [[220, 'dark'], [260, 'dark'], [320, 'dark'], [320, 'light'], [480, 'dark']]) {
    if (!wanted(`Widths ${w}px ${theme},deepseek,agents`)) continue
    const res = frame(w, `${theme},deepseek,agents`, { period: 'all' })
    // Per-property problems, naming the failing property (counts derive from AGENTS: every agent enabled).
    const problems = [
      res.error ? `frame error: ${res.error}` : null,
      !res.error && res.nameCount !== AGENTS.length ? `names ${res.nameCount} != ${AGENTS.length} agents` : null,
      !res.error && res.clipped.length ? `clipped names: ${res.clipped.join(', ')}` : null,
      !res.error && res.valCount !== AGENTS.length ? `values ${res.valCount} != ${AGENTS.length} agents` : null,
      !res.error && (res.valSpread == null || res.valSpread >= 1.5) ? `value right-edge spread ${res.valSpread}px >= 1.5px` : null,
      !res.error && res.numClipped !== 0 ? `${res.numClipped} values clipped` : null,
      !res.error && res.rowHeights.some((h) => h > (w < 260 ? 48 : 44)) ? `row too tall: ${res.rowHeights.join(', ')}` : null,
      !res.error && res.over.length ? `wider than the panel: ${res.over.join(', ')}` : null,
    ].filter(Boolean)
    problems.length ? fail(`${w}px ${theme} Agent usage row: ${problems.join('; ')}`) : pass(`${w}px ${theme}: all agent names and amounts fit on compact rows with aligned amounts`)
  }
  for (const w of [220, 260, 320]) {
    if (wanted(`Widths ${w}px dark,deepseek,agents,tab=balance`)) {
      const res = frame(w, 'dark,deepseek,agents,tab=balance')
      const problems = [
        res.error ? `frame error: ${res.error}` : null,
        !res.error && !res.planToggle ? 'Plan limits disclosure missing' : null,
        !res.error && res.visiblePlans !== 0 ? `visible plans ${res.visiblePlans} != 0` : null,
        !res.error && res.leftBals !== ACCOUNT_IDS.length ? `balances ${res.leftBals} != ${ACCOUNT_IDS.length} accounts` : null,
        !res.error && res.over.length ? `wider than the panel: ${res.over.join(', ')}` : null,
      ].filter(Boolean)
      problems.length ? fail(`${w}px Balance layout: ${problems.join('; ')}`) : pass(`${w}px: collapsed Plan limits and Balances fit with no visible countdown rows`)
    }
    if (wanted(`Widths ${w}px dark,pi`)) {
      const pi = frame(w, 'dark,pi')
      const problems = [
        pi.error ? `frame error: ${pi.error}` : null,
        !pi.error && pi.nameCount !== enabledAgents('pi').length ? `names ${pi.nameCount} != ${enabledAgents('pi').length} enabled agent` : null,
        !pi.error && pi.clipped.length ? `clipped names: ${pi.clipped.join(', ')}` : null,
        !pi.error && pi.over.length ? `wider than the panel: ${pi.over.join(', ')}` : null,
      ].filter(Boolean)
      problems.length ? fail(`${w}px Pi layout: ${problems.join('; ')}`) : pass(`${w}px: Pi's card and Agent usage row fit`)
    }
  }
  for (const [w, theme] of [[320, 'dark'], [400, 'dark'], [320, 'light'], [400, 'light']]) {
    const hash = `${theme},antigravity,tab=antigravity`
    if (!wanted(`Agent detail ${w}px ${theme}`)) continue
    const res = frame(w, hash)
    const problems = [
      res.error ? `frame error: ${res.error}` : null,
      !res.error && !res.agentDetail ? 'agent detail was not rendered' : null,
      !res.error && res.detailSummaries.length < 2 ? `only ${res.detailSummaries.length} actionable disclosure rows` : null,
      !res.error && res.detailSummaries.some((x) => x.height < 38 || x.right > w + 1) ? 'a disclosure row is too small or extends past the panel' : null,
      !res.error && res.over.length ? `wider than the panel: ${res.over.join(', ')}` : null,
    ].filter(Boolean)
    problems.length ? fail(`${w}px ${theme} Antigravity detail: ${problems.join('; ')}`) : pass(`${w}px ${theme}: Antigravity detail fits with ${res.detailSummaries.length} 40px disclosure rows`)
  }
  for (const [theme, hash] of [['dark', 'dark,deepseek,long,ds-long,ds-both,tab=balance'], ['light', 'light,deepseek,long,ds-long,ds-both,tab=balance']]) {
    if (!wanted(`Widths 320px ${theme} balance rows`)) continue
    const res = frame(320, hash)
    const problems = [
      res.error ? `frame error: ${res.error}` : null,
      !res.error && res.leftBals !== 3 ? `rows ${res.leftBals} != 3 provider/currency rows` : null,
      !res.error && res.balRows.some((r) => r.height > 48 || r.clipped || r.amountClipped || r.currencyClipped || !r.amountCurrencySeparated) ? `row geometry: ${JSON.stringify(res.balRows)}` : null,
      !res.error && res.over.length ? `wider than the panel: ${res.over.join(', ')}` : null,
    ].filter(Boolean)
    problems.length ? fail(`320px ${theme} balances: ${problems.join('; ')}`) : pass(`320px ${theme} balances render three compact rows without clipping: ${JSON.stringify(res.balRows)}`)
  }
  if (wanted('Widths 320px long provider balance rows')) {
    const res = frame(320, 'dark,long,ds-long,deepseek,tab=balance')
    const problems = [res.error ? `frame error: ${res.error}` : null, !res.error && res.leftBals !== 2 ? `rows ${res.leftBals} != 2` : null, !res.error && res.balRows.some((r) => r.clipped || r.amountClipped || r.currencyClipped || !r.amountCurrencySeparated || r.height > 48) ? `row rendering: ${JSON.stringify(res.balRows)}` : null, !res.error && res.over.length ? `wider than 320px: ${res.over.join(', ')}` : null].filter(Boolean)
    problems.length ? fail(`320px long provider balance rows: ${problems.join('; ')}`) : pass(`320px: ${res.leftBals} long provider rows fit; row heights ${res.balRows.map((r) => r.height).join(', ')}px; no clipping or overflow`)
  }
}
// ---- 6. listing images meet Orca's limits ----
section('Listing images')
if (!wanted('Listing images screenshots manifest images')) {
  // CHECK_ONLY matched no image check: skipped, like every other filtered section (full runs unaffected).
} else {
  const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))
  const png = (p) => {
    const b = readFileSync(join(root, p))
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20), kb: statSync(join(root, p)).size / 1024 }
  }
  const check = (label, p, { minW, minH, maxKB, square }) => {
    if (!p || !existsSync(join(root, p))) return fail(`${label}: file missing (${p})`)
    const { w, h, kb } = png(p)
    const bad = [w < minW || h < minH ? `${w}x${h} is below ${minW}x${minH}` : '', square && w !== h ? 'not square' : '', kb > maxKB ? `${Math.round(kb)} KB over ${maxKB} KB` : ''].filter(Boolean)
    bad.length ? fail(`${label}: ${bad.join('; ')}`) : pass(`${label}: ${w}x${h}, ${Math.round(kb)} KB`)
  }
  check('icon', manifest.icon, { minW: 128, minH: 128, maxKB: 256, square: true })
  check('cover', manifest.cover?.path, { minW: 800, minH: 500, maxKB: 1024 })
  let total = 0
  for (const s of manifest.screenshots ?? []) {
    check(`screenshot ${s.path}`, s.path, { minW: 1280, minH: 800, maxKB: 1536 })
    if (existsSync(join(root, s.path))) total += png(s.path).kb
    if (!s.alt) fail(`screenshot ${s.path}: alt text is required`)
  }
  const shots = manifest.screenshots ?? []
  // Expected screenshots derive from the media script's actual poster outputs (scripts/media/render.sh),
  // so the gate is: manifest screenshots are exactly what the script regenerates — no missing, extra or
  // renamed file. Set equality, not order: the manifest order is the store listing order (Codex before
  // OpenCode) while render.sh generates OpenCode before Codex, so order is not a property either proves.
  const media = readFileSync(join(root, 'scripts/media/render.sh'), 'utf8')
  const expectedShots = [...media.matchAll(/^poster\s+(\S+)/gm)].map((m) => m[1]).sort()
  const actualShots = shots.map((s) => s.path.replace(/^images\//, '')).sort()
  JSON.stringify(actualShots) === JSON.stringify(expectedShots) ? pass(`screenshots match scripts/media/render.sh outputs (${expectedShots.join(', ')})`) : fail(`screenshots are ${actualShots.join(', ')}; scripts/media/render.sh outputs ${expectedShots.join(', ')}`)
  const themes = new Set(shots.map((s) => s.theme))
  themes.has('light') && themes.has('dark') ? pass('at least one light and one dark screenshot') : fail(`screenshot themes: ${[...themes].join(', ')}`)
  total <= 8192 ? pass(`screenshots total ${Math.round(total)} KB`) : fail('screenshots exceed 8 MB')
  manifest.cover?.alt && manifest.cover.alt.length <= 160 ? pass('cover alt is at most 160 characters') : fail('cover alt is missing or over 160 characters')
  // Every file in images/ is used by the manifest or the README (social-preview.png is GitHub's, set by hand).
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const used = new Set([manifest.cover?.path, ...shots.map((s) => s.path), 'images/social-preview.png'])
  const unused = readdirSync(join(root, 'images')).map((f) => `images/${f}`).filter((f) => !used.has(f) && !readme.includes(f))
  unused.length ? fail(`unused images: ${unused.join(', ')}`) : pass('every image is used')
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
