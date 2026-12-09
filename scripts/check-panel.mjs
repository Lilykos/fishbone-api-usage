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

function dump(chrome, file, hash, budget = 6000) {
  const r = spawnSync(
    chrome,
    ['--headless=new', '--disable-gpu', '--no-sandbox', '--enable-logging=stderr', '--v=0', `--virtual-time-budget=${budget}`, '--dump-dom', `${pathToFileURL(file).href}#${hash}`],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 90_000 },
  )
  const dom = r.stdout ?? ''
  // An empty or app-less dump means Chrome failed or timed out: never let that read as a pass.
  if (!/id="app"[^>]*>\s*<\w/.test(dom)) throw new Error(`Chrome produced no rendered panel for #${hash} (${r.error?.message ?? 'empty DOM'})`)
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

const chrome = findChrome()
if (!chrome) {
  console.log('\nChrome/Chromium not found: skipped the rendering checks (set CHROME).')
  process.exit(failures ? 1 : 2)
}

// ---- 2. every view renders what it should, with no junk values ----
// Scenes are the mock's URL flags: OpenRouter alone by default, #deepseek for both accounts, #ds-only, #setup, and
// the error and stale states of each account (see makeMock in the panel).
section('Views')
const views = [
  ['Overview, both accounts', 'dark,deepseek', ['OpenRouter, DeepSeek', 'Spent', 'today', 'Overview', 'Balance', 'Today', 'This month', 'Days left', 'Reported', 'Worked out', '≈$0.90', 'All accounts', 'in dollars', 'Can make calls']],
  ['Overview, both accounts, light', 'light,deepseek', ['Spent', 'All accounts', "DeepSeek's share is worked out"]],
  ['Overview, OpenRouter only', 'dark', ['$33.34', 'Spent', 'OpenRouter', 'Days left', 'active keys']],
  ['Overview, DeepSeek only', 'dark,ds-only', ['$12.50', 'Spent', 'DeepSeek', '≈$18.60', 'Worked out', 'Can make calls']],
  ['Overview, monthly budget on one account', 'dark,budget', ['Monthly budget', 'Budget $25.00', 'over budget']],
  ['Overview, monthly budget across accounts', 'dark,deepseek,budget', ['All accounts', 'Budget $25.00', 'pace ~']],
  ['key warnings on Overview', 'dark', ['expires', 'has used 94% of its']],
  ['OpenRouter tab', 'dark,tab=openrouter', ['Balance and spend', 'from OpenRouter', 'Last 7 days', 'Credits a day', 'Spend', 'pace ~', 'Models', 'Token mix', 'cache hit', 'Activity', 'API keys']],
  ['OpenRouter tab, light', 'light,tab=openrouter', ['Token mix', 'Activity', 'API keys']],
  ['comparison', 'dark,tab=openrouter', ['previous 7'], { range: '7d' }],
  ['comparison needs history', 'dark,new,tab=openrouter', ['No spend recorded yet'], { range: '7d' }],
  ['tokens measure', 'dark,tab=openrouter', ['Tokens', 'cache hit', 'tokens in total'], { measure: 'tokens' }],
  ['open sections', 'dark,open,tab=openrouter', ['prompt to output', 'Cached prompt', 'Click a day to select it']],
  ['7-day range', 'dark,tab=openrouter', ['last 7 days'], { range: '7d' }],
  ['many models', 'dark,many,tab=openrouter', ['13 used', 'extra-model-7']],
  ['keys on the OpenRouter tab', 'dark,tab=openrouter', ['API keys', 'active keys', 'small keys', 'Inactive keys', '2 keys']],
  ['key health', 'dark,tab=openrouter', ['Expires', 'Near limit', 'monthly limit']],
  ['DeepSeek tab', 'dark,deepseek,tab=deepseek', ['Balance and spend', 'Can make calls', 'Spend per day', '≈ last 14 days', 'Balance trend', 'What DeepSeek reports', 'From DeepSeek', 'Worked out here', 'Runs out around', 'Top-ups seen', 'only reports your balance', 'Top up', 'Last 7 days', 'This month', 'A day', 'pace ≈']],
  ['DeepSeek tab, light', 'light,ds-only,tab=deepseek', ['Balance and spend', 'Spend per day']],
  ['OpenRouter tab without OpenRouter', 'light,ds-only,tab=openrouter', ['Connect OpenRouter', 'management key', 'encrypted secret store']],
  ['DeepSeek tab without DeepSeek', 'dark,tab=deepseek', ['Connect DeepSeek', 'API key', 'worked out here from how the balance moves']],
  ['settings', 'dark,deepseek,tab=settings', ['Settings', 'Back', 'Accounts', 'Connect either or both', 'Appearance', 'Banner', 'Quiet', 'Alerts and budgets', 'both accounts', 'Low balance', 'Data', 'Refresh every', 'Count BYOK usage', 'Days follow UTC', 'Orca Settings › Plugins']],
  ['settings list a missing account the same way', 'dark,tab=settings', ['Not connected', 'Connect DeepSeek', 'Connected']],
  ['coloured banner', 'dark,coloured,banner=gold,vivid', ['Left', 'about 42 days']],
  ['coloured banner, both accounts', 'light,deepseek,coloured,banner=graphite', ['Spent today']],
  ['setup (nothing connected)', 'dark,setup', ['Not connected yet', 'Connect an account', 'either one is enough', 'Connect OpenRouter', 'Connect DeepSeek', 'management key', 'API key', 'encrypted secret store']],
  ['empty (connected, nothing spent)', 'dark,empty,tab=openrouter', ['No spend recorded yet', 'Refresh now']],
  ['new account', 'dark,new,tab=openrouter', ['No spend recorded yet', 'No API keys']],
  ['OpenRouter stale', 'dark,stale', ['Offline', 'Showing cached data', 'Try again']],
  ['OpenRouter stale, its tab', 'dark,stale,tab=openrouter', ['OpenRouter offline since', 'Showing cached data', 'HTTP 503']],
  ['OpenRouter offline (no data)', 'dark,offline,deepseek', ["Couldn't load OpenRouter", 'Try again', 'Spent', 'DeepSeek']],
  ['OpenRouter key rejected', 'dark,revoked', ['Key rejected', 'Replace key', 'OpenRouter key rejected']],
  ['low balance', 'dark,low', ['days left', 'until around']],
  ['DeepSeek low warning', 'light,deepseek-low', ['DeepSeek has about 2 days left']],
  ['DeepSeek waiting for a reading', 'dark,ds-only,ds-waiting', ['Waiting for the first balance reading', 'Read it now']],
  ['DeepSeek error (nothing read)', 'dark,ds-only,ds-error', ["Couldn't read the DeepSeek balance", 'Try again', "Couldn't read DeepSeek"]],
  ['DeepSeek stale', 'light,deepseek,ds-stale,tab=deepseek', ["Couldn't read DeepSeek since", 'Showing the last reading', 'Try again']],
  ['DeepSeek stale on Overview', 'light,deepseek,ds-stale', ['Offline: DeepSeek since', 'Showing cached data', 'DeepSeek offline']],
  ['DeepSeek key rejected', 'light,deepseek,ds-rejected', ['Key rejected', 'Replace key', 'DeepSeek key rejected']],
  ['Claude Code on: estimates, its real limits from Anthropic, and models', 'dark,claude,tab=claude', ['Claude Code', 'estimate', 'Today', 'Last 7 days', 'This month', '41% used', '72% used', 'reported by Claude', 'so far', 'Plan', 'Max 20x', 'resets in', 'claude-opus-5-5', 'How this is worked out', 'Read now', 'never saved, logged or shown']],
  ['Claude limits still being asked for say so, and what to do if macOS asks', 'dark,claude-limits-pending,tab=claude', ['Asking Anthropic for your limits', 'choose Allow', 'worked out']],
  ['Claude limits that could not be read say why, keep a worked-out window and offer a retry', 'dark,claude-limits-error,tab=claude', ["didn't accept Claude Code's sign-in", 'worked out from your messages', 'Try again', 'worked out']],
  ['Codex on: estimates, the limits it reports and models', 'dark,codex,tab=codex', ['Codex', 'estimate', 'Plan', 'Plus', 'Today', 'Last 7 days', 'This month', 'resets in', '34% used', 'Weekly', '59% used', 'reported by Codex', 'gpt-6.1-sol', 'How this is worked out', 'Read now']],
  ['Claude Code while the first read is running', 'dark,agents-scanning,tab=claude', ['Reading your session files', '(26%)']],
  ['Overview shows every source and one total of everything', 'dark,deepseek,agents', ['OpenRouter', 'DeepSeek', 'Claude Code', 'Codex', 'OpenCode', 'OMP', '41%', '18%', '5-hour', 'Weekly', 'Everything', 'Adds up OpenRouter, DeepSeek, Claude Code, Codex, OpenCode and OMP', 'at API list prices', 'not your subscription']],
  ['OpenCode with Go: recorded cost, Go meters with percent and reset, and its models', 'dark,opencode,tab=opencode', ['recorded', 'Today', 'This month', '18% used', '46% used', '31% used', 'Monthly', 'reported by OpenCode Go', 'glm-5.2', 'never saved, logged or shown', 'went through provider keys']],
  ['OpenCode without a Go subscription shows its cost and no limits section', 'dark,opencode-nogo,tab=opencode', ['recorded', 'This month']],
  ['OpenCode Go limits that could not be read say why and offer a retry', 'dark,opencode,opencode-limits-error,tab=opencode', ["didn't accept your sign-in", 'Try again']],
  ['OMP: recorded cost, the part through OpenRouter and DeepSeek, and models', 'dark,omp,tab=omp', ['recorded', 'Today', 'deepseek/deepseek-v4.1-flash', 'went through provider keys', 'counts it here in full']],
  ['A Codex limit nearly used', 'light,agents-low,tab=codex', ['93% used']],
  ['An agent with no usage yet', 'dark,codex,agents-none,tab=codex', ['No Codex usage found']],
  ['DeepSeek in yuan is never added to dollars', 'dark,deepseek,cny', ['$33.34', '¥12.50', 'Spent', "isn't added to dollars"]],
  ['keys labelled by agent', 'dark,tab=openrouter,agents', ['Claude Code', 'Codex', 'n8n', 'Not labelled']],
  ['keys with no labels hint at it', 'dark,tab=openrouter', ['set “Used by”']],
]
// Seeds the panel's remembered range/measure in a temp copy, since the hash only picks the view and the scene.
function seededHtml(prefs) {
  return html.replace('<script>', () => `<script>try{localStorage.setItem('fishbone-api-usage:prefs',JSON.stringify(${JSON.stringify(prefs)}))}catch(e){}</script><script>`)
}
function seeded(prefs) {
  const f = join(tmp, `seeded-${Object.values(prefs).join('-')}.html`)
  writeFileSync(f, seededHtml(prefs))
  return f
}

// CHECK_ONLY=<regex> runs only the views and behaviours whose name, scene or steps match it (handy when the machine is slow).
const only = process.env.CHECK_ONLY ? new RegExp(process.env.CHECK_ONLY, 'i') : null
for (const [name, hash, expect, prefs] of views) {
  if (only && !only.test(`${name} ${hash}`)) continue
  let dom, log
  try {
    ;({ dom, log } = dump(chrome, prefs ? seeded(prefs) : panelPath, hash))
  } catch (e) {
    fail(`${name}: ${e.message}`)
    continue
  }
  const text = visibleText(dom)
  const missing = expect.filter((s) => !text.toLowerCase().includes(s.toLowerCase().replace(/'/g, '')) && !text.toLowerCase().includes(s.toLowerCase()))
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
  for (const tab of ['overview', 'openrouter', 'deepseek', 'settings']) {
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

// ---- 4. click-through behaviours (a script driven inside the page, like a person would) ----
section('Behaviours')
function drive(hash, steps, prefs) {
  if (only && !only.test(`${hash} ${steps}`)) return []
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
    const tab = async (id) => { await click('[role="tab"][data-val="' + id + '"]'); await wait(300); };
    try { await wait(900); ${steps} } catch (e) { check('script error: ' + e.message, false); }
    document.body.insertAdjacentHTML('beforeend', '<pre id="__results">' + JSON.stringify(results) + '</pre>');
  })();</script>`
  // A function replacement: the driver's own `$$` and `$'` must not be read as replacement patterns.
  writeFileSync(f, (prefs ? seededHtml(prefs) : html).replace('</body>', () => `${driver}</body>`))
  const { dom } = dump(chrome, f, hash, 45_000)
  const m = stripScripts(dom).match(/<pre id="__results">([\s\S]*?)<\/pre>/)
  if (!m) return [['the driver did not finish', false]]
  return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'))
}
const report = (results) => results.forEach(([name, ok]) => (ok ? pass(name) : fail(name)))

try {
  // The header, the tabs and the menu: structure and keyboard.
  report(drive('dark,deepseek,claude,codex', `
    localStorage.clear();
    check('the header shows the logo as one image, out of the tab order, then the name', !!$('.fb-head [role="img"][aria-label="fishbone API Usage logo"] svg') && !$('.fb-head [role="img"] [tabindex]') && $('.fb-head h1 > svg[role="img"]').getAttribute('aria-label') === 'fishbone API Usage');
    {
      // The lockup: a 37px logo, the wordmark beside it with the same top, drawn at 37px × (viewBox height / 100) so
      // the name's baseline lands on the logo's bottom; the refresh and ⋯ buttons on the same row, the accounts under it.
      const logo = $('.hd-logo').getBoundingClientRect(), wm = $('.fb-head h1 > svg').getBoundingClientRect();
      const vb = $('.fb-head h1 > svg').viewBox.baseVal, near = (a, b) => Math.abs(a - b) < 0.5;
      check('the logo is 37px', near(logo.width, 37) && near(logo.height, 37));
      check("the wordmark's top is the logo's top, 10px to its right", near(wm.top, logo.top) && near(wm.left - logo.right, 10));
      check("the wordmark is drawn at the logo's height × viewBox height / 100, so the name sits on the logo's bottom", near(wm.height, 37 * vb.height / 100) && near(wm.width, 37 * vb.width / 100));
      check('the wordmark is not focusable and has no text of its own', $('.fb-head h1 > svg').getAttribute('focusable') === 'false' && !$('.fb-head h1 [tabindex]') && $('.fb-head h1').textContent.trim() === '');
      check('"fishbone" is faded and the name takes the text colour', getComputedStyle($('.fb-head h1 > svg path')).fill === getComputedStyle($('.hd-ctx')).color && getComputedStyle($('.fb-head h1 > svg path:last-child')).fill === getComputedStyle(document.body).color);
      const ctl = $('.hd-ctl').getBoundingClientRect(), ctx = $('.hd-ctx').getBoundingClientRect();
      check('refresh and ⋯ sit at the end of the lockup row, the accounts line and the headline under it', ctl.left >= wm.right && ctl.top < logo.bottom && ctx.top >= wm.bottom && $('.hd-headline').getBoundingClientRect().top >= ctx.bottom);
    }
    check('the context line names the connected accounts', $('.hd-ctx').textContent === 'OpenRouter, DeepSeek, Claude Code, Codex');
    check('the headline says what everything cost today and this month, in one plain sentence with no pill, and no balance', /^Spent ≈?\\$[\\d,.]+ today · ≈?\\$[\\d,.]+ in [A-Z][a-z]+/.test($('.hd-headline').textContent.replace(/\\s+/g, ' ')) && !$('.hl-pill') && !/left/.test($('.hd-headline').textContent));
    const tabs = $$('[role="tablist"] [role="tab"]');
    check('the tablist has five tabs: Overview, OpenRouter, DeepSeek, Claude, Codex', tabs.length === 5 && tabs.map((t) => t.dataset.val).join() === 'overview,openrouter,deepseek,claude,codex');
    check('only the selected tab is in the tab order, and the panel is labelled by it', tabs.filter((t) => t.tabIndex === 0).length === 1 && $('[role="tabpanel"]').getAttribute('aria-labelledby') === 'tab-overview');
    check('Overview has one card per account, with the same four facts', $$('.acard:not(.ag)').length === 2 && $$('.acard:not(.ag)').every((c) => ['Balance', 'Today', 'This month', 'Days left'].every((k) => c.innerText.toLowerCase().includes(k.toLowerCase()))));
    check('every fact says whether it was reported or worked out', $$('.acard .tile').every((t) => /Reported|Worked out|in 7 days|after|Estimated|Counted|resets|since/.test(t.querySelector('.s').innerText)));
    check("DeepSeek's spend is marked as an estimate (≈), its balance is not", /≈/.test($('#ac-deepseek').closest('.acard').querySelector('.tile:nth-child(2) .v').innerText) && !/≈/.test($('#ac-deepseek').closest('.acard').querySelector('.tile .v').innerText));
    check('no provider gets a coloured card', $$('.acard').every((c) => getComputedStyle(c).backgroundColor === getComputedStyle($$('.acard')[0]).backgroundColor));
    tabs[0].focus(); await key(tabs[0], 'ArrowRight');
    check('ArrowRight selects and focuses the next tab', $('[role="tab"][aria-selected="true"]').dataset.val === 'openrouter' && document.activeElement.dataset.val === 'openrouter');
    await key(document.activeElement, 'End');
    check('End jumps to the last tab', $('[role="tab"][aria-selected="true"]').dataset.val === 'codex' && document.activeElement.dataset.val === 'codex');
    await key(document.activeElement, 'ArrowRight');
    check('the arrows wrap around', $('[role="tab"][aria-selected="true"]').dataset.val === 'overview');
    await key(document.activeElement, 'ArrowLeft');
    await key(document.activeElement, 'Home');
    check('Home jumps to the first tab', $('[role="tab"][aria-selected="true"]').dataset.val === 'overview' && document.activeElement.dataset.val === 'overview');
    for (const [id, marker] of [['openrouter', 'Token mix'], ['deepseek', 'What DeepSeek reports'], ['overview', 'Everything']]) {
      await tab(id);
      check('the ' + id + ' tab shows its content', txt().includes(marker));
    }
    await click('[data-act="tab"][data-fk="more:deepseek"]');
    check("a card's Details opens its account's tab", $('[role="tab"][aria-selected="true"]').dataset.val === 'deepseek');
    await tab('overview');
    await click('[data-act="menu"]');
    check('the ⋯ menu opens on Settings, focused', !!$('.menu[role="menu"]') && document.activeElement.dataset.act === 'settings' && $('[data-act="menu"]').getAttribute('aria-expanded') === 'true');
    check('it offers to top up each connected account, and the CSV exports', /Add OpenRouter credits/.test($('.menu').innerText) && /Top up DeepSeek/.test($('.menu').innerText) && $$('.menu [data-act="export"]').length === 3);
    await key(document.activeElement, 'ArrowDown');
    check('ArrowDown moves through the menu', document.activeElement.dataset.act === 'add-credits');
    await key(document.activeElement, 'ArrowUp'); await key(document.activeElement, 'ArrowUp');
    check('and wraps from the top to the bottom', document.activeElement.dataset.val === 'keys');
    await key(document.activeElement, 'Escape');
    check('Escape closes the menu and returns focus to ⋯', !$('.menu') && document.activeElement.dataset.act === 'menu');
    await click('[data-act="menu"]'); await click('[data-act="settings"]');
    check('Settings opens as a full view with a Back button, in place of the tabs', !!$('[data-act="back"]') && !$('[role="tablist"]') && /Alerts and budgets/.test(txt()));
    await key(document.activeElement || document.body, 'Escape');
    check('Escape leaves Settings for the tab it came from, focus back on ⋯', !$('[data-act="back"]') && $('[role="tab"][aria-selected="true"]').dataset.val === 'overview' && document.activeElement.dataset.act === 'menu');
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await click('[data-act="back"]');
    check('Back does the same', !$('[data-act="back"]') && !!$('[role="tablist"]'));
    check('the footer says when the data was read', /Updated (just now|\\d+ min ago)/.test($('.p-foot').innerText));
  `))
  // The OpenRouter tab: range, measure, models, background refreshes, and Settings forms surviving refreshes.
  report(drive('dark,tab=openrouter', `
    localStorage.clear();
    await click('[data-act="range"][data-val="7d"]'); await wait(500);
    check('switching to 7D updates the labels', /last 7 days/.test(txt()));
    await click('[data-act="measure"][data-val="tokens"]'); await wait(500);
    check('switching to Tokens retitles the chart', $('#h-spend') && $('#h-spend').textContent === 'Tokens');
    await click('[data-act="measure"][data-val="cost"]'); await wait(500);
    await click('[data-act="model"]'); await wait(200);
    check('clicking a model opens its details inline', !!$('.mdetail') && /Requests/.test($('.mdetail').innerText) && /Cache hit/.test($('.mdetail').innerText));
    check('a selected model is drawn in the chart', !!$('.chart.sel') && !!$('.chart .b-model'));
    await click('[data-act="model"][aria-expanded="true"]'); await wait(200);
    check('clicking it again closes the details', !$('.mdetail'));
    check('the key-needs-attention dot sits on the OpenRouter tab', !!$('[role="tab"][data-val="openrouter"] .tab-dot'));
    window.scrollTo(0, 400); await wait(200);
    const before = window.scrollY;
    window.orca.emit('report.changed', { at: Date.now() }); await wait(900);
    check('a background refresh does not move the scroll position', before > 100 && Math.abs(window.scrollY - before) < 5);
    window.scrollTo(0, 0);
    await click('[data-act="menu"]'); await click('[data-act="settings"]');
    await click('[data-act="replace"]');
    const k = $('#mgmt'); k.value = 'sk-or-v1-half-typed'; k.focus();
    window.orca.emit('report.changed', { at: Date.now() }); await wait(900);
    check('a key being typed survives a background refresh', $('#mgmt') && $('#mgmt').value === 'sk-or-v1-half-typed');
    const mins = $('[data-fk="set:refreshMinutes"]');
    if (mins) { mins.focus(); mins.value = '4'; window.orca.emit('report.changed', { at: Date.now() }); await wait(900); }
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
    localStorage.clear();
    await click('[data-act="range"][data-val="30d"]'); await click('[data-act="measure"][data-val="cost"]'); await wait(600);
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
    window.orca.emit('report.changed', { at: Date.now() }); await wait(900);
    check('open sections stay open after a refresh', !!$('#b-mix') && !!$('.heat'));
    check('the open state is remembered for next time', (JSON.parse(localStorage.getItem('fishbone-api-usage:prefs') || '{}').open || {}).heat === true);
    const cells = $$('.heat .cell');
    check('the heatmap covers 26 weeks', cells.length === 182);
    cells[cells.length - 45].dispatchEvent(new MouseEvent('click', { bubbles: true })); await wait(1200);
    check('a heatmap day outside the range widens it and selects the day', $('[data-act="range"][data-val="all"]').getAttribute('aria-checked') === 'true' && !!$('[data-act="unpin"]') && !!$('.heat .cell.pinned'));
    await tab('overview');
    const warns = () => $$('.attn').length;
    const n = warns();
    await click('[data-act="dismiss-warn"]');
    check('a warning on Overview closes with its X', n > 0 && warns() === n - 1);
    window.orca.emit('report.changed', { at: Date.now() }); await wait(900);
    check('a closed warning stays closed after a refresh', warns() === n - 1);
    check('warnings have no links', !$$('.attn').some((w) => w.querySelector('a, [data-act="tab"]')));
  `))
  // Keys, in their own section of the OpenRouter tab.
  report(drive('dark,tab=openrouter', `
    localStorage.clear();
    await click('[data-act="krange"][data-val="30d"]');
    const total = () => $('#h-keys').closest('section').querySelector('.readout .v').innerText;
    const t30 = total();
    await click('[data-act="krange"][data-val="7d"]');
    check('Keys has its own range switch', /last 7 days/.test($('#h-keys').innerText) && total() !== t30);
    await click('[data-act="krange"][data-val="all"]');
    check('All shows lifetime key spend', /all time/.test($('#h-keys').innerText));
    await click('[data-act="range"][data-val="7d"]'); await wait(600);
    check('the Keys range is kept apart from the chart range', /all time/.test($('#h-keys').innerText) && $('[data-act="range"][data-val="7d"]').getAttribute('aria-checked') === 'true');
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
    localStorage.clear();
    await click('[data-act="range"][data-val="30d"]'); await wait(600);
    const box = $('#u-models .mbox');
    check('every model is listed (13), inside a box that scrolls', $$('[data-act="model"]').length === 13 && box.scrollHeight > box.clientHeight);
    check('the page has no visible scrollbar', getComputedStyle(document.documentElement).scrollbarWidth === 'none');
    box.scrollTop = 120;
    window.orca.emit('report.changed', { at: Date.now() }); await wait(900);
    check('the Models box keeps its scroll position across a refresh', $('#u-models .mbox').scrollTop > 60);
  `))
  // Setup: both accounts as equals; either key alone is enough.
  report(drive('dark,setup,agents', `
    check('agent-only users see their agents without connecting an account', !!$('#ac-claude') && !!$('#ac-codex') && !$('.setup'));
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    check('agent-only users can open source settings', !!$('[data-set="claudeUsage"]'));
    for (const k of ['claudeUsage', 'codexUsage', 'opencodeUsage', 'ompUsage']) { $('[data-set="' + k + '"]').click(); await wait(900); }
    await click('[data-act="back"]');
    check('agent-only users can reopen Settings after switching every agent off', /Every source is switched off/.test(txt()) && !!$('[data-fk="settings:none"]'));
  `))
  report(drive('dark,deepseek,agents', `
    await window.orca.plugin.request('settings.set', { showDeepseek: false, claudeUsage: false });
    window.orca.emit('settings.changed', { at: Date.now() }); await wait(1200);
    check('external settings changes hide the account and agent immediately', !$('[role="tab"][data-val="deepseek"]') && !$('[role="tab"][data-val="claude"]') && !/DeepSeek|Claude Code/.test($('.hd-ctx').innerText));
    await tab('omp');
    check('hidden account names do not appear in agent overlap notes', !/DeepSeek/.test($('#tabpanel').innerText));
  `))
  report(drive('dark,setup', `
    check('setup offers OpenRouter and DeepSeek side by side, each with its own form', !!$('#mgmt') && !!$('#ds-key') && $$('.setup .connect').length === 2 && !$('[role="tablist"]'));
    check('each says where the key goes', $$('.setup .connect').every((c) => /encrypted secret store/.test(c.innerText)));
    $('#ds-key').value = 'bad'; await click('[data-act="ds-save"]'); await wait(600);
    check('a rejected key shows its error and stays on setup', !!$('#ds-key') && /DeepSeek rejected this key/.test(txt()) && $('#ds-msg').getAttribute('role') === 'alert');
    $('#ds-key').value = 'sk-good-deepseek-key'; await click('[data-act="ds-save"]'); await wait(1600);
    check('a DeepSeek key alone opens the panel on Overview', $('[role="tab"][aria-selected="true"]') && $('[role="tab"][aria-selected="true"]').dataset.val === 'overview' && $$('.acard:not(.ag)').length === 1 && /DeepSeek/.test($('.acard:not(.ag)').innerText));
    check('the key is shown masked, never as typed', !/sk-good-deepseek-key/.test(txt()));
  `))
  report(drive('dark,setup', `
    $('#mgmt').value = 'bad'; await click('[data-act="save-keys"]'); await wait(600);
    check('a rejected OpenRouter key shows its error', !!$('#mgmt') && /rejected/.test(txt()));
    $('#mgmt').value = 'sk-or-v1-good'; await click('[data-act="save-keys"]'); await wait(1600);
    check('an OpenRouter key alone leads to the dashboard', !!$('[role="tab"][data-val="openrouter"]') && $$('.acard:not(.ag)').length === 1 && /OpenRouter/.test($('.acard:not(.ag)').innerText));
  `))
  // DeepSeek alone is fully usable: no OpenRouter skeleton, no OpenRouter-only menu items.
  report(drive('dark,ds-only', `
    await wait(600);
    check('Overview shows one card, DeepSeek, and no OpenRouter skeleton', $$('.acard:not(.ag)').length === 1 && /DeepSeek/.test($('.acard:not(.ag) h2').innerText) && !$('.skel') && !$('.later'));
    check('the headline reads from DeepSeek alone', /^Spent ≈\\$/.test($('.hd-headline').textContent));
    check('the footer has a time (from the DeepSeek reading)', /Updated/.test($('.p-foot').innerText));
    await click('[data-act="menu"]');
    check('the menu offers Settings and Top up DeepSeek, nothing OpenRouter-only', /Settings/.test($('.menu').innerText) && /Top up DeepSeek/.test($('.menu').innerText) && !/OpenRouter/.test($('.menu').innerText) && !$('.menu [data-act="export"]'));
    await click('[data-act="menu"]');
    await tab('openrouter');
    check('the OpenRouter tab offers to connect it, with its form inline', /Connect OpenRouter/.test(txt()) && !!$('#mgmt'));
    $('#mgmt').value = 'sk-or-v1-good'; await click('[data-act="save-keys"]'); await wait(1600);
    check('connecting it there shows its data in place', !$('#mgmt') && /Balance and spend/.test(txt()) && /API keys/.test(txt()));
    await tab('overview');
    check('and Overview now has both cards and the total across them', $$('.acard:not(.ag)').length === 2 && /All accounts/.test(txt()));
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
  report(drive('dark,tab=deepseek', `
    localStorage.clear();
    check('without a DeepSeek key its tab offers to connect it, and Overview has one card', /Connect DeepSeek/.test(txt()) && !!$('#ds-key'));
    $('#ds-key').value = 'bad'; await click('[data-act="ds-save"]'); await wait(600);
    check('a rejected DeepSeek key shows its error', /DeepSeek rejected this key/.test(txt()) && !!$('#ds-key'));
    $('#ds-key').value = 'sk-good-deepseek-key'; await click('[data-act="ds-save"]'); await wait(1600);
    check('a good key turns the tab into the DeepSeek view, no trip to Settings', !$('#ds-key') && /Balance and spend/.test(txt()) && !!$('.ds-bars') && !!$('.ds-spark') && /From DeepSeek/.test(txt()) && /Worked out here/.test(txt()));
    check('it keeps the honest note that DeepSeek only reports its balance', /only reports your balance/.test(txt()));
    check('it is a full view, not a collapsible card', !$('[data-act="toggle"][data-val="ds"]') && $$('.tabpanel > .ucard').length >= 4);
    await tab('overview');
    check('Overview now has a card for each account', $$('.acard:not(.ag)').length === 2 && /^Spent /.test($('.hd-headline').innerText));
    await click('[data-act="menu"]'); await click('[data-act="settings"]');
    check('Settings lists both accounts the same way', $$('.acct-sec').length === 2 && $$('.acct-sec .badge.ok').length === 2 && $$('.acct-sec [data-act$="test"]').length === 2);
    await click('[data-act="ds-test"]'); await wait(800);
    check('DeepSeek has its own Test connection', /balance updated/.test(txt()));
    await click('[data-act="ds-remove"]');
    check('disconnecting DeepSeek asks first', !!$('[data-act="ds-remove-yes"]'));
    await click('[data-act="ds-remove-yes"]'); await wait(1200);
    check('then lists it as not connected, offering to connect it again', /Not connected/.test(txt()) && !!$('[data-act="ds-add"]'));
    const style = () => $('[data-set="bannerStyle"]');
    check('the header is quiet by default: the headline sits in it and there is no banner', !!$('.fb-head .hd-headline') && !$('.banner') && !$('[data-set="bannerColor"]'));
    style().value = 'coloured'; style().dispatchEvent(new Event('change', { bubbles: true })); await wait(150);
    check('Banner: Coloured brings the banner and its colour settings', !!$('.banner[aria-label="Spend"]') && !$('.fb-head .hd-headline') && !!$('[data-set="bannerColor"]'));
    check('with the banner the header keeps its lockup: logo and wordmark top-aligned, the controls beside them', (() => { const l = $('.fb-head .hd-logo').getBoundingClientRect(), w = $('.fb-head h1 > svg').getBoundingClientRect(); return Math.abs(l.height - 37) < 0.5 && Math.abs(w.top - l.top) < 0.5 && !!$('.fb-head .hd-row .hd-ctl'); })());
    const preview = () => $$('.bn-preview');
    check('Settings shows exactly one banner preview', preview().length === 1 && preview()[0].getAttribute('aria-hidden') === 'true' && !preview()[0].querySelector('[data-fk]'));
    const top = () => $('.banner[aria-label="Spend"]').className;
    check('the banner starts purple and quiet', /\\bc-purple\\b/.test(top()) && !/\\bvivid\\b/.test(top()));
    const colour = $('[data-set="bannerColor"]');
    colour.value = 'gold'; colour.dispatchEvent(new Event('change', { bubbles: true })); await wait(150);
    check('picking a colour restyles the banner and its preview at once', /\\bc-gold\\b/.test(top()) && /\\bc-gold\\b/.test(preview()[0].className));
    $('[data-set="bannerVivid"]').click(); await wait(800);
    window.orca.emit('report.changed', { at: Date.now() }); await wait(900);
    check('the banner choice is saved, not just shown', /\\bc-gold\\b/.test(top()) && /\\bvivid\\b/.test(top()));
    check('the banner style is the Orca setting, not a panel preference', (await window.orca.plugin.request('settings.get')).bannerStyle === 'coloured' && !('bannerStyle' in JSON.parse(localStorage.getItem('fishbone-api-usage:prefs') || '{}')));
    style().value = 'quiet'; style().dispatchEvent(new Event('change', { bubbles: true })); await wait(800);
    check('Banner: Quiet puts the headline back in the header', !$('.banner') && !!$('.fb-head .hd-headline'));
    const budget = $('[data-set="monthlyBudgetUsd"]');
    check('Settings has an optional monthly budget that covers both accounts', !!budget && +budget.value === 0 && /both accounts/.test(budget.closest('.srow').innerText));
    budget.value = '100'; budget.dispatchEvent(new Event('change', { bubbles: true })); await wait(900);
    await click('[data-act="back"]'); await tab('overview'); await wait(600);
    check('saving a monthly budget shows its meter on Overview', !!$('[aria-label="Monthly budget used"]') && /Budget \\$100.00/.test(txt()));
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    const input = $('[data-set="monthlyBudgetUsd"]');
    input.value = '0'; input.dispatchEvent(new Event('change', { bubbles: true })); await wait(900);
    await click('[data-act="back"]'); await wait(600);
    check('setting it to zero hides the meter', !$('[aria-label="Monthly budget used"]'));
  `))
  // Claude Code and Codex: switched on in Settings, and never added to the account totals while off.
  report(drive('dark,tab=claude,deepseek', `
    localStorage.clear();
    check('an agent that is switched off has no tab, and a saved tab for it falls back to Overview', !$('[role="tab"][data-val="claude"]') && !$('[role="tab"][data-val="codex"]') && $('[role="tab"][aria-selected="true"]').dataset.val === 'overview');
    check('and no card, no line in the total, no name in the header', !$('#ac-claude') && !$('#ac-codex') && !/Claude/.test(txt()));
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    check('Settings has a switch for each agent, both off, and none for the limits', !!$('[data-set="claudeUsage"]') && !$('[data-set="claudeUsage"]').checked && !!$('[data-set="codexUsage"]') && !$('[data-set="codexUsage"]').checked && !$('[data-set="claudeLimits"]'));
    $('[data-set="claudeUsage"]').click(); await wait(1400);
    await click('[data-act="back"]');
    check('turning Claude Code on gives it a tab, and only it', !!$('[role="tab"][data-val="claude"]') && !$('[role="tab"][data-val="codex"]'));
    await tab('claude');
    check('the tab has no switch of its own: Settings is the one place', !$('[data-act="agents-on"]'));
    const claude = $('#h-ag-claude').closest('section').innerText;
    check('the agent is named by its tab, not again inside: no title row, only the estimate mark', !$('.ag-title') && getComputedStyle($('#h-ag-claude')).position === 'absolute' && !!$('.ag-meta .badge'));
    check("Claude's limits are Anthropic's own report: percent used, no offer and no extra switch", /41% used/.test(claude) && /72% used/.test(claude) && /reported by Claude/.test(claude) && !/real limits/i.test(claude));
    check('its costs are marked as estimates and its models listed', /≈\\$/.test(claude) && /estimate/i.test(claude) && $$('.ag-models').length === 1 && /claude-opus-5-5/.test(claude));
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    $('[data-set="codexUsage"]').click(); await wait(1400);
    await click('[data-act="back"]');
    await tab('codex');
    const codex = $('#h-ag-codex').closest('section').innerText;
    check("Codex's limits are reported by Codex, with a percent", /34% used/.test(codex) && /59% used/.test(codex) && /reported by Codex/.test(codex) && /gpt-6.1-sol/.test(codex) && /≈\\$/.test(codex));
    await click('[data-act="tab"][data-val="overview"]');
    const everything = $('#h-all') && $('#h-all').closest('section');
    check('the Overview has a card for each agent that is on, with its limits', !!$('#ac-claude') && !!$('#ac-codex') && /41%/.test($('#ac-claude').closest('section').innerText) && /34%/.test($('#ac-codex').closest('section').innerText));
    check('the total is of everything: each source on its own line, agents included', !!everything && /Everything/.test(everything.innerText) && $$('.srcs li').length === 4 && /Claude Code/.test(everything.innerText) && /Codex/.test(everything.innerText) && /not your subscription/.test(everything.innerText));
    check('the header spends the same total as the Everything card, agents included', $('.hd-headline b').innerText === everything.querySelector('.pair .v').innerText.replace(/\\s+/g, ''));
    check('the Everything card is the first thing on the Overview after the period, above the cards', !!($('#h-all').compareDocumentPosition($('.acards')) & 4));
    $('.acard.ag [data-act="tab"][data-val="claude"]').click(); await wait(300);
    check('a card on the Overview opens that agent tab', $('[role="tab"][aria-selected="true"]').dataset.val === 'claude');
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    check('both switches are on now', $('[data-set="claudeUsage"]').checked && $('[data-set="codexUsage"]').checked);
    $('[data-set="claudeUsage"]').click(); await wait(1400);
    await click('[data-act="back"]');
    check('turning Claude Code off takes its tab away, and leaves Codex, on Overview', !$('[role="tab"][data-val="claude"]') && !!$('[role="tab"][data-val="codex"]') && $('[role="tab"][aria-selected="true"]').dataset.val === 'overview' && !$('#ac-claude') && !!$('#ac-codex'));
    check('and out of the total', !/Claude Code/.test($('#h-all').closest('section').innerText));
  `))
  // The Show switches: every source can be switched off, and off means gone from the panel and from every total.
  report(drive('dark,agents,deepseek', `
    localStorage.clear();
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    const keys = ['showOpenrouter', 'showDeepseek', 'claudeUsage', 'codexUsage', 'opencodeUsage', 'ompUsage'];
    check('Settings has one switch for each of the six sources, in a group of their own, all on', keys.every((k) => !!$('[data-set="' + k + '"]') && $('[data-set="' + k + '"]').checked) && /Show in the panel/.test(txt()));
    check('each switch is a labelled switch, and the source has its logo', keys.every((k) => $('[data-set="' + k + '"]').getAttribute('role') === 'switch' && /^Show /.test($('[data-set="' + k + '"]').getAttribute('aria-label'))) && $$('.src-t .prov-av svg').length === 6);
    $('[data-set="showDeepseek"]').click(); await wait(1200);
    check('the switch for DeepSeek stays off and says Saved', !$('[data-set="showDeepseek"]').checked && /Saved/.test($('#set-saved').innerText));
    check('its key stays: Settings still lists the account as connected', /Test connection/.test(txt()) && /Connected/.test(txt()));
    await click('[data-act="back"]');
    check('DeepSeek is gone: no tab, no card, not in the header, not in the total', !$('[role="tab"][data-val="deepseek"]') && !$('#ac-deepseek') && !/DeepSeek/.test($('.hd-ctx').innerText) && !/DeepSeek/.test($('#h-all').closest('section').innerText) && $$('.srcs li').length === 5);
    check('and nothing else on the panel mentions it', !/DeepSeek/.test($('#tabpanel').innerText));
    await click('[data-act="menu"]'); check('and the ⋯ menu no longer offers to top it up', !/Top up DeepSeek/.test($('.menu').innerText)); await click('[data-act="settings"]'); await wait(500);
    $('[data-set="ompUsage"]').click(); await wait(1200);
    $('[data-set="opencodeUsage"]').click(); await wait(1200);
    await click('[data-act="back"]');
    check('agents go the same way: tab, card and line in the total', !$('[role="tab"][data-val="omp"]') && !$('[role="tab"][data-val="opencode"]') && !$('#ac-omp') && !$('#ac-opencode') && $$('.srcs li').length === 3);
    await tab('openrouter');
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    $('[data-set="showOpenrouter"]').click(); await wait(1200);
    await click('[data-act="back"]');
    check('switching off the tab you are on drops you on Overview', $('[role="tab"][aria-selected="true"]').dataset.val === 'overview' && !$('[role="tab"][data-val="openrouter"]'));
    check('OpenRouter is out of the total too, leaving Claude Code and Codex', $$('.srcs li').length === 2 && !/OpenRouter/.test($('#tabpanel').innerText));
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    for (const k of ['claudeUsage', 'codexUsage']) { $('[data-set="' + k + '"]').click(); await wait(1200); }
    await click('[data-act="back"]');
    check('with everything off the panel says so and offers Settings', /Every source is switched off/.test(txt()) && !!$('[data-act="settings"][data-fk="settings:none"]') && !$('.acard'));
    await click('[data-act="settings"][data-fk="settings:none"]'); await wait(300);
    $('[data-set="showOpenrouter"]').click(); await wait(1200);
    await click('[data-act="back"]');
    check('switching one back on brings it back', !!$('#ac-openrouter') && !!$('[role="tab"][data-val="openrouter"]'));
  `))
  // The period: Today, 7D, 30D and All feed every source's figure and the total, and each details page has them all.
  report(drive('dark,agents,deepseek', `
    localStorage.clear();
    const radios = () => $$('.pbar [role="radio"]');
    check('the Overview opens with a period control: Today, 7D, 30D, All, Today chosen', radios().map((r) => r.innerText).join() === 'Today,7D,30D,All' && radios()[0].getAttribute('aria-checked') === 'true' && radios().filter((r) => r.tabIndex === 0).length === 1);
    const num = (t) => +String(t).replace(/[^0-9.]/g, '');
    const lines = () => $$('.srcs li').map((li) => num(li.querySelector('.d').innerText.replace(/[a-z]+$/i, '')));
    const total = () => num($('#h-all').closest('section').querySelector('.pair .v').innerText);
    check('today: the total is the sum of its lines', Math.abs(lines().reduce((a, b) => a + b, 0) - total()) < 0.05 + lines().length * 0.01);
    const today = total();
    await click('[data-act="period"][data-val="7d"]');
    check('7D: the control, the labels and every card follow', radios()[1].getAttribute('aria-checked') === 'true' && /7 days/.test($('.pair').innerText) && $$('.acard .tile .k').some((k) => /7 days/i.test(k.innerText)) && !$$('.acard .tile .k').some((k) => /^today$/i.test(k.innerText.trim())));
    check('7D: the total grew and is still the sum of its lines', total() > today && Math.abs(lines().reduce((a, b) => a + b, 0) - total()) < 0.05 + lines().length * 0.01);
    await click('[data-act="period"][data-val="30d"]');
    check('30D: Claude Code shows its 30-day cost, OpenRouter and DeepSeek theirs', /2,810/.test($('#ac-claude').closest('section').innerText) && /≈\\$21\\.30/.test($('#ac-deepseek').closest('section').innerText) && /30 days/i.test($('#ac-openrouter').closest('section').innerText));
    check('30D: every source line says 30d', $$('.srcs li .d small').every((x) => /30d/.test(x.innerText)));
    const d30 = total();
    await click('[data-act="period"][data-val="all"]');
    check('All: from the day each agent keeps, and its card says since when', total() >= d30 && /since/.test($('#ac-claude').closest('section').innerText) && /≈\\$24\\.90/.test($('#ac-deepseek').closest('section').innerText));
    check('All: OpenRouter and the combined total identify incomplete lifetime data', /≥/.test($('#ac-openrouter').closest('section').innerText) && /≥/.test($('#h-all').closest('section').querySelector('.pair .v').innerText) && /records may be incomplete/.test($('#h-all').closest('section').innerText));
    check('the month stays beside the period, and the budget does not move with it', /so far, UTC month/.test($('.pair').innerText));
    await tab('claude');
    check('the Claude tab shows today, 7, 30 days, this month and all time at once', ['Today', 'Last 7 days', 'Last 30 days', 'This month', 'All time', 'Tokens, 30 days', 'Tokens, all time'].every((k) => new RegExp(k, 'i').test($('#h-ag-claude').closest('section').innerText)) && /since/.test($('#h-ag-claude').closest('section').innerText));
    await tab('openrouter');
    check('the OpenRouter tab does too', ['Today', 'Last 7 days', 'Last 30 days', 'This month', 'All time'].every((k) => new RegExp(k, 'i').test($('#tabpanel').innerText)));
    await tab('deepseek');
    check('and the DeepSeek tab, marked as worked out', ['Today', 'Last 7 days', 'Last 30 days', 'This month', 'All time'].every((k) => new RegExp(k, 'i').test($('#tabpanel').innerText)) && /≈\\$21\\.30/.test($('#tabpanel').innerText));
    await tab('overview');
    check('the choice is kept when you come back to Overview', radios()[3].getAttribute('aria-checked') === 'true');
  `))
  // OpenCode and OMP: tabs only where they are on the machine, Go limits with nothing to paste, and full agent totals.
  report(drive('dark,agents,deepseek', `
    const tabIds = $$('[role="tab"]').map((t) => t.dataset.val).join();
    check('with all four agents here, the tabs are Overview, OpenRouter, DeepSeek, Claude, Codex, OpenCode, OMP', tabIds === 'overview,openrouter,deepseek,claude,codex,opencode,omp');
    const everything = $('#h-all').closest('section');
    check('the Everything total lists six sources, one line each', $$('.srcs li').length === 6 && /OpenCode/.test(everything.innerText) && /OMP/.test(everything.innerText));
    check('agents count in full, and the note says what overlaps with the accounts', /count in full/.test(everything.innerText));
    const omp = [...$$('.srcs li')].find((li) => /OMP/.test(li.innerText)).innerText;
    check('OMP counts everything it spent, including what went through the two accounts', /\\$0\\.62/.test(omp));
    await tab('opencode');
    check('the OpenCode tab shows its Go meters, with nothing to paste or disconnect', /18% used/.test(txt()) && !$('input[type="password"]') && !/Disconnect|API key/.test(txt()));
    await click('[data-act="menu"]'); await click('[data-act="settings"]'); await wait(500);
    check('Settings has a switch for OpenCode and for OMP', !!$('[data-set="opencodeUsage"]') && !!$('[data-set="ompUsage"]'));
  `))
  // Errors and stale data: alerts with Try again, cached data never blank.
  report(drive('dark,offline,deepseek', `
    const alert = $('.acard [role="alert"]');
    check("OpenRouter's error is an alert inside its card, with Try again", !!alert && /Couldn't load OpenRouter/.test(alert.innerText) && !!alert.querySelector('button') && /Try again/.test(alert.innerText));
    check('DeepSeek still shows its data beside it', /\\$12\\.50/.test($('#ac-deepseek').closest('.acard').innerText));
    check('the OpenRouter tab is marked for attention', !!$('[role="tab"][data-val="openrouter"] .tab-dot'));
  `))
  report(drive('dark,stale,tab=openrouter', `
    const n = $('.notice.warn');
    check('stale OpenRouter data shows a warning with the cached data under it', !!n && /Showing cached data/.test(n.innerText) && /Try again/.test(n.innerText) && !!$('.chart'));
  `))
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
    check('tabs are buttons with visible labels, and the attention dot has a spoken label', $$('[role="tab"]').every((t) => t.tagName === 'BUTTON') && /needs attention/.test($('[role="tab"][data-val="openrouter"]').innerText + $('[role="tab"][data-val="openrouter"]').textContent));
  `))
  report(drive('dark,tab=openrouter,agents', `
    localStorage.clear(); await wait(1500);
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
} catch (e) {
  fail(`behaviour run: ${e.message}`)
}

// ---- 5. narrow and wide layouts: nothing wider than the panel at Orca's widths ----
section('Widths')
{
  const frame = (w, hash) => {
    const f = join(tmp, `width-${w}-${hash.replace(/\W+/g, '-')}.html`)
    writeFileSync(f, `<!doctype html><html><body style="margin:0"><iframe id="f" style="width:${w}px;height:1200px;border:0" src="${pathToFileURL(panelPath).href}#${hash}"></iframe>
      <script>setTimeout(() => { try { const d = document.getElementById('f').contentDocument; const over = [...d.querySelectorAll('#app *')].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > ${w} + 1 && !el.closest('.tabs'); }).map((el) => el.className || el.tagName).slice(0, 5); const two = getComputedStyle(d.querySelector('.acards') || d.body).gridTemplateColumns.split(' ').length; document.body.insertAdjacentHTML('beforeend', '<pre id="__w">' + JSON.stringify({ over, two }) + '</pre>'); } catch (e) { document.body.insertAdjacentHTML('beforeend', '<pre id="__w">' + JSON.stringify({ error: e.message }) + '</pre>'); } }, 3000);</script></body></html>`)
    const r = spawnSync(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--allow-file-access-from-files', '--virtual-time-budget=8000', '--dump-dom', pathToFileURL(f).href], { encoding: 'utf8', timeout: 90_000 })
    const m = stripScripts(r.stdout || '').match(/<pre id="__w">([\s\S]*?)<\/pre>/)
    return m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')) : { error: 'no result' }
  }
  for (const w of [220, 320, 480]) {
    for (const hash of ['dark,deepseek', 'light,deepseek,tab=openrouter', 'dark,deepseek,tab=deepseek', 'light,setup', 'dark,deepseek,tab=settings']) {
      const res = frame(w, hash)
      if (res.error) fail(`${w}px ${hash}: ${res.error}`)
      else res.over.length ? fail(`${w}px ${hash}: wider than the panel: ${res.over.join(', ')}`) : pass(`${w}px ${hash}: fits`)
    }
  }
  const narrow = frame(320, 'dark,deepseek'), wide = frame(480, 'dark,deepseek')
  narrow.two === 1 && wide.two === 2 ? pass('account cards stack under 480px and sit side by side from 480px') : fail(`account card columns: ${narrow.two} at 320px, ${wide.two} at 480px`)
}
// ---- 6. listing images meet Orca's limits ----
section('Listing images')
{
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
  const names = shots.map((s) => s.path.replace(/^images\//, '')).join(', ')
  names === 'screenshot-overview.png, screenshot-openrouter.png, screenshot-deepseek.png, screenshot-claude.png, screenshot-codex.png, screenshot-opencode.png' ? pass('six screenshots: Overview, OpenRouter, DeepSeek, Claude Code, Codex, OpenCode') : fail(`screenshots are ${names}`)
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
