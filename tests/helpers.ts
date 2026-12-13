// Shared scaffolding for the plugin's unit tests: one temp-home factory, the transcript and SQLite fixture
// builders, fake-fetch primitives and the single fixture loader. Imported by the suites under src/ (the Orca
// test kit resolves this file across folders); it is not itself a test file, so the runner does not pick it up.
//
// This file is scaffolding only. Every assertion, and every transcript's secret payload, stays in the suite that
// owns it, so a leak check keeps checking the same sentinel text.
// @ts-ignore node typings are not shipped with Orca's test kit
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
// @ts-ignore node typings are not shipped with Orca's test kit
import { tmpdir } from 'node:os'
// @ts-ignore node typings are not shipped with Orca's test kit
import { dirname, join } from 'node:path'
import { AGENT_KINDS, type AgentKind, type AgentSettingKey } from '../src/core/agent-registry'
import { pbEncode, type PbPair } from '../src/core/antigravity-test-helpers'
import { agentRoots } from '../src/node/agent-scan'

declare const process: { env: Record<string, string | undefined> }

// ---- the shared clock ----

/**
 * The one fixed instant the December-2026 suites mean: 2026-12-05T12:00:00Z. agents, agent-insights,
 * agent-scan and agent-scan-replay all declared this exact value, so it lives here once.
 */
export const NOW = Date.parse('2026-12-05T12:00:00Z')

/**
 * The limits suites (core/claude-limits, node/claude-limits, node/opencode-login) all mean 2026-12-07T12:00:00Z
 * instead: their sign-ins, limits and reset times are relative to that day. Same instant in all three, so it has
 * its own name rather than being folded into NOW and changing every expectation by two days.
 */
export const NOW_LIMITS = Date.parse('2026-12-07T12:00:00Z')

export const DAY = 86_400_000
export const HOUR = 3_600_000

/** An ISO string or a millisecond timestamp, as the builders accept either. */
const when = (at: string | number | undefined, fallback: string): string =>
  at === undefined ? fallback : typeof at === 'number' ? new Date(at).toISOString() : at

const ms = (at: string | number): number => (typeof at === 'number' ? at : Date.parse(at))

// ---- temp homes ----

type Roots = ReturnType<typeof agentRoots>

export interface HomePaths {
  /** The Claude Code project folder the suites write transcripts into (.claude/projects/proj-a). */
  claude: string
  /** The Claude Code projects folder itself, when a suite needs a second project. */
  claudeRoot: string
  /** The Codex session day folder (.codex/sessions/2026/12/05). */
  codex: string
  /** The Codex sessions folder itself. */
  codexRoot: string
  omp: string
  pi: string
  opencode: string
  antigravity: string
}

export interface HomeScope {
  home: string
  roots: Roots
  paths: HomePaths
}

// FISHBONE_STATE_DIR is saved/restored (and cleared inside) so a suite running in a throwaway home
// resolves its agent state file from that HOME, never from a directory an earlier suite pointed at.
const ENV_KEYS = ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'FISHBONE_STATE_DIR'] as const

// SQLite handles opened by the builders below, so withHome can close them even when a test did not.
const openDbs: { path: string; db: { close(): void } }[] = []

function trackDb(path: string, db: { close(): void }): void {
  openDbs.push({ path, db })
}

/** Closes every database opened under `home`; a handle the test already closed is simply forgotten. */
function closeDbsUnder(home: string): void {
  for (let i = openDbs.length - 1; i >= 0; i--) {
    if (!openDbs[i].path.startsWith(home)) continue
    const { db } = openDbs[i]
    openDbs.splice(i, 1)
    try { db.close() } catch { /* the test closed it already */ }
  }
}

/**
 * A throwaway home for one test, with the standard transcript folders made and the environment pointed at it.
 * `run` receives the home, the roots `agentRoots` derives from it and the folders themselves; `setup` runs after
 * the folders and environment are ready, so a suite can write its own transcript before the code under test runs.
 * The environment is saved and restored, and the home removed, even when the test throws.
 */
export async function withHome<T>(
  run: (home: HomeScope) => Promise<T> | T,
  setup?: (home: HomeScope) => void | Promise<void>,
): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'fishbone-test-'))
  const saved = ENV_KEYS.map((k) => [k, process.env[k]] as const)
  const paths: HomePaths = {
    claude: join(home, '.claude', 'projects', 'proj-a'),
    claudeRoot: join(home, '.claude', 'projects'),
    codex: join(home, '.codex', 'sessions', '2026', '12', '05'),
    codexRoot: join(home, '.codex', 'sessions'),
    omp: join(home, '.omp', 'agent', 'sessions'),
    pi: join(home, '.pi', 'agent', 'sessions'),
    opencode: join(home, '.local', 'share', 'opencode'),
    antigravity: join(home, '.gemini', 'antigravity-cli', 'conversations'),
  }
  try {
    mkdirSync(paths.claude, { recursive: true })
    mkdirSync(paths.codex, { recursive: true })
    process.env.HOME = home
    delete process.env.CLAUDE_CONFIG_DIR
    delete process.env.CODEX_HOME
    delete process.env.XDG_CONFIG_HOME
    delete process.env.FISHBONE_STATE_DIR
    const scope: HomeScope = { home, roots: agentRoots({}, home), paths }
    if (setup) await setup(scope)
    return await run(scope)
  } finally {
    closeDbsUnder(home)
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    rmSync(home, { recursive: true, force: true })
  }
}

// ---- SQLite ----

/** `node:sqlite`, or null on a Node that does not ship it (the suites skip themselves then, as before). */
async function sqlite(): Promise<any | null> {
  // @ts-ignore node:sqlite has no typings here
  return await import('node:sqlite').catch(() => null)
}

/** Opens (and tracks for cleanup) a database at `path`, making its folder first. */
export async function openSqlite(path: string): Promise<any | null> {
  const lib: any = await sqlite()
  if (!lib) return null
  mkdirSync(dirname(path), { recursive: true })
  const db = new lib.DatabaseSync(path)
  trackDb(path, db)
  return db
}

/** One finished (or still being written) OpenCode assistant message. */
export interface OpenCodeMessage {
  id: string
  /** When the message was created. */
  at: string | number
  /** `time_updated`; a changed row moves it past the cursor. Defaults to `at` plus a second. */
  updated?: string | number
  session?: string
  model?: string
  provider?: string
  input?: number
  output?: number
  reasoning?: number
  cacheRead?: number
  cacheWrite?: number
  /** The cost OpenCode wrote down; required, since these rows exist to be counted. */
  cost: number
  /** False writes `time: {}` and no completion, as OpenCode does while a message is still streaming. */
  done?: boolean
  /** Message text; never read by the scanner, and the leak assertions rely on the default sentinel. */
  text?: string
}

const OPENCODE_MESSAGE =
  'INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)'

/**
 * An OpenCode v2 database with one session per id used and one assistant row per message. The v2 schema is the
 * one the current scanner reads; costs are what OpenCode recorded, so no price table is involved.
 */
export async function makeOpenCodeDb(dir: string, rows: OpenCodeMessage[]): Promise<any | null> {
  const db = await openSqlite(join(dir, 'opencode.db'))
  if (!db) return null
  db.exec('CREATE TABLE session_v2 (id text primary key, fork_session_id text, time_created integer, directory text)')
  db.exec('CREATE TABLE session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)')
  const addSession = db.prepare('INSERT INTO session_v2 VALUES (?, NULL, ?, ?)')
  const addMessage = db.prepare(OPENCODE_MESSAGE)
  const sessions = new Set<string>()
  for (const [i, row] of rows.entries()) {
    const session = row.session ?? 's1'
    const created = ms(row.at)
    if (!sessions.has(session)) {
      addSession.run(session, created - HOUR, '/work')
      sessions.add(session)
    }
    addMessage.run(
      row.id, session, 'assistant', i + 1, created, row.updated === undefined ? created + 1000 : ms(row.updated),
      JSON.stringify({
        model: { id: row.model ?? 'kimi-k3', providerID: row.provider ?? 'opencode-go' },
        tokens: {
          input: row.input ?? 1000,
          output: row.output ?? 100,
          reasoning: row.reasoning ?? 20,
          cache: { read: row.cacheRead ?? 500, write: row.cacheWrite ?? 0 },
        },
        cost: row.cost,
        time: (row.done ?? true) ? { completed: created + 900 } : {},
        content: row.text ?? 'SECRET TEXT',
      }),
    )
  }
  return db
}

/** Builds in a scratch folder, then moves the database and SQLite sidecars to an exact scanner-visible name. */
export async function makeNamedOpenCodeDb(
  dir: string,
  scratchName: string,
  filename: string,
  rows: OpenCodeMessage[],
): Promise<string | null> {
  const scratch = join(dir, scratchName)
  mkdirSync(scratch, { recursive: true })
  const db = await makeOpenCodeDb(scratch, rows)
  if (!db) return null
  db.close()
  const source = join(scratch, 'opencode.db')
  const target = join(dir, filename)
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(source + suffix)) renameSync(source + suffix, target + suffix)
  }
  return target
}

/** One row of OpenCode's credential table: the sign-in OpenCode Go is asked with. */
export interface OpenCodeCredential {
  value: unknown
  active: number
  integration?: string
  label?: string
}

/** An OpenCode database with a credential table, as OpenCode keeps its sign-ins. */
export async function makeOpenCodeCredentialDb(dir: string, rows: OpenCodeCredential[]): Promise<any | null> {
  const db = await openSqlite(join(dir, 'opencode.db'))
  if (!db) return null
  db.exec('CREATE TABLE credential (id text primary key, integration_id text, label text, value text, active integer, time_created integer, time_updated integer)')
  const add = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?, ?)')
  rows.forEach((r, i) => add.run(`c${i}`, r.integration ?? 'opencode', r.label ?? 'Personal', JSON.stringify(r.value), r.active, i, i))
  return db
}

/** One Antigravity response step, as its CLI writes it into a conversation database. */
export interface AntigravityStep {
  /** When the step was recorded; defaults to the shared NOW. */
  at?: string | number
  /** The numeric model id in the metadata; defaults to the fixture model below. */
  modelNumber?: number
  input?: number
  output?: number
  /** The response id; null writes a step with no response id. Default 'r1'. */
  response?: string | null
  /** False writes a step with no usage record, as a conversation step without tokens has. */
  usage?: boolean
  /** The step type: 15 is a model response, 14 the user's message. Default 15. */
  type?: number
  /** 3 is finished, 1 is still being written. Default 3. */
  status?: number
  /** A whole metadata blob, overriding the generated response metadata. */
  metadata?: Uint8Array
  /** The step payload; the user's message carries the secret text here. */
  payload?: Uint8Array | null
}

export interface AntigravityDbOptions {
  /** The database file name. Default 'conv-a.db'. */
  name?: string
  /** The model number the conversation was recorded with. Default 1527. */
  modelNumber?: number
  /** The model name that number maps to. Default 'gemini-4-hydrogen-low'. */
  modelName?: string
  /** False leaves gen_metadata empty, for a copied conversation with no model row. */
  genMetadata?: boolean
}

/**
 * The protobuf metadata blob Antigravity writes for one step: its creation time, then (unless the step has no
 * usage record) the model number and token counts. Exposed so a test can rewrite a step's metadata the way the
 * CLI does when a response finishes.
 */
export function antigravityMetadata(step: Omit<AntigravityStep, 'metadata' | 'payload' | 'type' | 'status'> = {}, modelNumber = 1527): Uint8Array {
  const secs = Math.floor(ms(step.at ?? NOW) / 1000)
  const created: PbPair[] = [[1, secs], [2, 0]]
  const usage: PbPair[] = [[1, step.modelNumber ?? modelNumber], [2, step.input ?? 0], [3, step.output ?? 0], [7, step.response ?? 'r1']]
  return pbEncode([[1, created], ...((step.usage ?? true) ? [[9, usage] as PbPair] : [])])
}

/**
 * An Antigravity per-conversation database: the steps table and, unless asked otherwise, the gen_metadata row
 * that names its model. The metadata blob is built with the production reader's own protobuf encoder
 * (antigravity-test-helpers), so the byte layout here is the same one the tests for that encoder use.
 */
export async function makeAntigravityDb(dir: string, steps: AntigravityStep[], options: AntigravityDbOptions = {}): Promise<any | null> {
  const db = await openSqlite(join(dir, options.name ?? 'conv-a.db'))
  if (!db) return null
  db.exec('CREATE TABLE steps (idx integer primary key, step_type integer, status integer, metadata blob, step_payload blob)')
  db.exec('CREATE TABLE gen_metadata (idx integer primary key, data blob, size integer)')
  const modelNumber = options.modelNumber ?? 1527
  if (options.genMetadata ?? true) {
    const model: PbPair[] = [[1, modelNumber], [28, options.modelName ?? 'gemini-4-hydrogen-low']]
    db.prepare('INSERT INTO gen_metadata VALUES (0, ?, 0)').run(pbEncode([[3, model]]))
  }
  const add = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)')
  steps.forEach((step, i) => {
    add.run(i, step.type ?? 15, step.status ?? 3, step.metadata ?? antigravityMetadata(step, modelNumber), step.payload ?? null)
  })
  return db
}

// ---- transcript builders ----

export interface ClaudeLineOptions {
  id?: string
  /** The line's timestamp, as ISO text or milliseconds. Default '2026-12-05T10:20:00Z'. */
  at?: string | number
  model?: string
  requestId?: string
  input?: number
  output?: number
  cacheRead?: number
  /** The cache-write split, in tokens; the total follows from them unless `cacheWrite` says otherwise. */
  cacheWrite5m?: number
  cacheWrite1h?: number
  /** `cache_creation_input_tokens`; defaults to the two split values added together. */
  cacheWrite?: number
  /** The message text, never read by the scanner. Default 'SECRET TEXT'. */
  text?: string
  /** Extra fields on the line itself. */
  extra?: Record<string, unknown>
  /** Extra fields inside `message.usage`, merged last (optionally removing one by setting it undefined). */
  usage?: Record<string, unknown>
}

/** One Claude Code assistant line, as the scanner parses it. */
export function claudeLine(options: ClaudeLineOptions = {}): Record<string, unknown> {
  const id = options.id ?? 'msg_1'
  const cacheWrite5m = options.cacheWrite5m ?? 0
  const cacheWrite1h = options.cacheWrite1h ?? 0
  return {
    type: 'assistant',
    timestamp: when(options.at, '2026-12-05T10:20:00Z'),
    requestId: options.requestId ?? `req_${id}`,
    ...options.extra,
    message: {
      id,
      model: options.model ?? 'claude-sonnet-5-5',
      content: [{ type: 'text', text: options.text ?? 'SECRET TEXT' }],
      usage: {
        input_tokens: options.input ?? 0,
        output_tokens: options.output ?? 0,
        cache_read_input_tokens: options.cacheRead ?? 0,
        cache_creation_input_tokens: options.cacheWrite ?? cacheWrite5m + cacheWrite1h,
        cache_creation: { ephemeral_5m_input_tokens: cacheWrite5m, ephemeral_1h_input_tokens: cacheWrite1h },
        ...options.usage,
      },
    },
  }
}

/** The limit report the Codex fixtures share: Plus, 34% of a 5-hour window and 18% of a weekly one. */
export const CODEX_LIMITS = {
  plan_type: 'plus',
  primary: { used_percent: 34, window_minutes: 300, resets_at: Math.floor(NOW / 1000) + 7200 },
  secondary: { used_percent: 18, window_minutes: 10080, resets_at: Math.floor(NOW / 1000) + 86400 },
}

export interface CodexCountOptions {
  at?: string | number
  /** The running total so far, as Codex reports it, not the turn's delta. */
  input?: number
  cached?: number
  output?: number
  /** True adds Codex's shared limit report. */
  limits?: boolean
}

/** One Codex `token_count` line, carrying the session's running totals. */
export function codexCount(options: CodexCountOptions = {}): string {
  return JSON.stringify({
    type: 'event_msg',
    timestamp: when(options.at, '2026-12-05T08:01:00Z'),
    payload: {
      type: 'token_count',
      info: { total_token_usage: { input_tokens: options.input ?? 0, cached_input_tokens: options.cached ?? 0, output_tokens: options.output ?? 0 } },
      ...(options.limits ? { rate_limits: CODEX_LIMITS } : {}),
    },
  }) + '\n'
}

export interface CodexTurnOptions extends CodexCountOptions {
  session?: string
  turn?: string
  /** The root turn id; defaults to `turn`. */
  root?: string
  model?: string
}

/**
 * One Codex turn as a transcript body: the session metadata, the turn context, then its running token total.
 * Two files with the same session and turn are a copy of one turn; two turns differ in `turn`.
 */
export function codexTurn(options: CodexTurnOptions = {}): string {
  const at = when(options.at, '2026-12-05T08:00:00Z')
  const session = options.session ?? 's1'
  const turn = options.turn ?? 't1'
  return [
    { type: 'session_meta', timestamp: at, payload: { id: session, cwd: '/work' } },
    { type: 'turn_context', timestamp: at, payload: { model: options.model ?? 'gpt-6.1-terra', turn_id: turn, root_turn_id: options.root ?? turn } },
    { type: 'event_msg', timestamp: when(options.at, '2026-12-05T08:01:00Z'), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: options.input ?? 0, cached_input_tokens: options.cached ?? 0, output_tokens: options.output ?? 0 } }, ...(options.limits ? { rate_limits: CODEX_LIMITS } : {}) } },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n'
}

export interface PiLineOptions {
  id?: string
  at?: string | number
  provider?: string
  model?: string
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  /** The cost Pi recorded, which is what the scanner counts. */
  cost?: number
  /** Overrides `totalTokens`; defaults to input plus output. */
  totalTokens?: number
  text?: string
}

/** One Pi (or OMP) assistant line: the cost the harness wrote down, never a list price. */
export function piLine(options: PiLineOptions = {}): string {
  const input = options.input ?? 0
  const output = options.output ?? 0
  return JSON.stringify({
    type: 'message',
    id: options.id ?? 'm1',
    parentId: null,
    timestamp: when(options.at, '2026-12-05T08:00:00Z'),
    message: {
      role: 'assistant',
      model: options.model ?? 'gpt-5.6-terra',
      provider: options.provider ?? 'openai',
      content: [{ type: 'text', text: options.text ?? 'SECRET TEXT' }],
      usage: {
        input,
        output,
        cacheRead: options.cacheRead ?? 0,
        cacheWrite: options.cacheWrite ?? 0,
        totalTokens: options.totalTokens ?? input + output,
        cost: { total: options.cost ?? 0 },
      },
    },
  }) + '\n'
}

// ---- fake fetch ----

/** One reply with a JSON body, for a dependency that takes a `fetch`. */
export const reply = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

/** A JSON response, optionally with headers. */
export const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers })

export type FetchCall = { url: string; init: RequestInit }

/**
 * A fake fetch that records every call and answers with `handler(call number, url, init)`. The routing itself
 * stays in the suite that needs it; this only records and delegates.
 */
export function captureFetch(handler: (n: number, url: string, init: RequestInit) => Response | Promise<Response>): { fetch: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = []
  const f = (async (input: unknown, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return handler(calls.length, call.url, call.init)
  }) as unknown as typeof fetch
  return { fetch: f, calls }
}

// ---- fixtures and the agent roster ----

/** Loads a file from tests/fixtures, with or without its `.json` suffix, from any suite's folder. */
export function loadFixture<T = any>(name: string): T {
  const file = name.endsWith('.json') ? name : `${name}.json`
  return JSON.parse(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8')) as T
}

/** Every `*Usage` setting off, derived from the agent registry so a newly added agent cannot default on. */
export const AGENT_SETTINGS_FALSE: Record<AgentSettingKey, boolean> =
  Object.fromEntries(AGENT_KINDS.map((kind) => [`${kind}Usage`, false])) as Record<AgentSettingKey, boolean>

/** The `enabled` map the worker returns: every agent off except the kinds listed. */
export function enabledMap(on: readonly AgentKind[]): Record<AgentKind, boolean> {
  const wanted = new Set<AgentKind>(on)
  return Object.fromEntries(AGENT_KINDS.map((kind) => [kind, wanted.has(kind)])) as Record<AgentKind, boolean>
}
