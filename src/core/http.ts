// One authenticated GET over the wire, shared by the API clients. Transport only: it applies the Bearer header,
// the timeout and the JSON read, and reports what the server did. Which statuses mean what, how often to retry and
// what to say all stay in each client, because they are policy (and, for the error wording, a privacy boundary).
//
// Fetch-placement convention (documented in T19; no code moved): shared transport lives here in core, and the
// parse/policy around it stays with each client. Fetchers that need machine-touching plumbing — stored
// credentials, login/session files, subprocesses — live in src/node/ (e.g. claude-limits.ts there, whose core
// namesake is parse-only); plain API clients whose only input is a key handed to them (OpenRouter, DeepSeek,
// OpenCode Go) fetch from their core modules over this transport. Moving those fetches into node/ was rejected:
// it would churn every caller and test for no payoff, since none of them touches the machine beyond the request.

export type HttpResult =
  /** The server answered 2xx with a JSON body. */
  | { kind: 'json'; status: number; body: unknown }
  /** The server answered with a non-2xx status; `retryAfterMs` is its Retry-After when it sent a usable one. */
  | { kind: 'status'; status: number; retryAfterMs?: number }
  /** The server answered 2xx, but the body was not readable JSON. */
  | { kind: 'unreadable'; status: number }
  /** No answer: the request failed or timed out. */
  | { kind: 'network' }

export interface HttpRequest {
  url: string
  /** Sent as `Authorization: Bearer <key>`. */
  key: string
  timeoutMs: number
  /** Extra headers, after the defaults; they may override `Accept`. */
  headers?: Record<string, string>
  /** The caller's fetch, for tests; the global one when absent. */
  fetch?: typeof fetch
}

/** Retry-After in seconds; undefined when absent or not a number of seconds. */
export function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined
  const seconds = Number(header.trim())
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  return Math.round(seconds * 1000)
}

/**
 * Asks `url` once. Never throws: a failed request comes back as `network` with no detail, so the underlying text
 * (which may carry the key) can never reach an error message.
 */
export async function getJson(req: HttpRequest): Promise<HttpResult> {
  const doFetch = req.fetch ?? ((i, init) => fetch(i, init))
  let res: Response
  try {
    res = await doFetch(req.url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${req.key}`, Accept: 'application/json', ...req.headers },
      signal: AbortSignal.timeout(req.timeoutMs),
    })
  } catch {
    return { kind: 'network' }
  }
  if (!res.ok) {
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'))
    return retryAfterMs === undefined ? { kind: 'status', status: res.status } : { kind: 'status', status: res.status, retryAfterMs }
  }
  try {
    return { kind: 'json', status: res.status, body: await res.json() }
  } catch {
    return { kind: 'unreadable', status: res.status }
  }
}
