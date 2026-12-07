# What's left: the panel leads with what you have left

Date: 2026-12-07 · Branch: `agents` · Status: draft for approval

## Intent

When the owner opens the panel, the question is: **how much do I have left on each subscription and each API balance?** Today the panel answers a different one. It leads with spend ("Spent ≈$152.82 today"), and it adds real money (OpenRouter, DeepSeek) to subscription estimates at API prices (Claude, Codex). In the preview data about $151 of that $152.82 is Claude's estimate, money nobody paid. Seven tabs, one per source, also make the answer hard to find: it takes three to five tabs to see everything that is left.

The redesign makes "what's left" the first screen and the headline. Spend stays, one tab away, with paid money kept apart from subscription use priced at API rates.

## Goals

- One screen answers "what's left" for every plan and every balance, readable in about two seconds, in the narrow Orca sidebar.
- Every plan shows the limit you will hit first, as **what's left** (a bar that drains), and when it comes back.
- Every balance shows money left and roughly how many days it lasts.
- The header says what needs you, in the same terms ("Codex has 30% of its week left", "DeepSeek runs out in ~4 days"), and is calm when nothing does.
- Each source keeps its own logo in its identity colour (the owner asked for this).
- Spend moves to a Spend tab that never adds subscription estimates to money paid.

## Non-goals

- No new data sources and no new requests. Everything shown already exists in `Report`, `DeepSeekView` and `AgentsView`.
- No split of agent spend by account (which of OpenRouter or DeepSeek an OpenCode or OMP message went through). `via` stays a single amount.
- No change to alerts, notifications, Settings fields, key handling, the worker or the protocol.

## Anti-goals (would be a failure even if it works)

- A percentage that looks exact but is not: a window worked out from messages (no reported percent) must never show a % or a full bar.
- Adding Claude's or Codex's API-price estimate into a total of money paid.
- Rows that jump order when numbers change. People find things by place; urgency is shown by colour and the headline, not by re-sorting.
- Losing anything the current tabs show. Every chart, key list, model list and setting stays reachable.

## Approaches considered

| | What it is | Trade-off |
|---|---|---|
| **A. One "What's left" screen** (chosen) | Plans and balances on one screen; Spend on a second tab; tap a row for that source's details. | Answers the question in one look. The Claude and Codex dollar estimates move to Spend, one tap away. |
| B. Two overviews, Plans and Balances | Each kind gets a tab showing every window at once. | Nothing hidden behind "the tightest window", but the question takes two tabs and more scrolling. |
| C. By agent | One row per agent with its plan and the balances it draws on. | Shows who drains what, but splits balances across agents; most API spend has no agent. |

The owner picked A, with the logos kept. Mockups of all three: `whats-left-layouts-a1.html` in this chat's scratch folder (not in the repo).

## The design

### Navigation

- Two tabs replace the seven: **What's left** (id `left`, the default) and **Spend** (id `spend`).
- Every source has a **details page**: what its tab shows today (`openrouterHtml`, `deepseekHtml`, `agentTabHtml`). A details page opens from its row and has a header row with a **‹ Back** button (the Settings pattern, `set-top`), the source's logo in its identity colour, and its name. The tab bar is hidden on a details page, as it is in Settings.
- The panel always opens on a tab, never on a details page: the saved `tab` pref holds only `left` or `spend`, and any other saved value (`overview` or an old per-source tab) maps to `left`. Opening a details page is not saved. A URL hash such as `#claude` or `#openrouter` still opens that details page directly. Back returns to the tab you came from. *(My call, from the review: What's left must be the first screen, including right after the upgrade.)*
- The tab dot (a 5px "needs attention" mark) stays: on What's left when any row is amber or red.

### Header

Logo, wordmark, refresh and ⋯ as now. The context line still lists the sources that are on. The headline changes:

- **Something needs you:** the facts, most urgent first, at most two, then "+N more" when there are more. Same tones as now (amber `warn`, red `danger`). Examples: "Codex has 30% of its week left", "DeepSeek runs out in ~4 days", "OpenRouter key rejected", "Claude's limits not read".
- **Nothing does:** one calm line naming the lowest plan, if there is one: "Plenty left · lowest is Claude's 5-hour, 38%". With no plans, "Plenty left · ~12 days on OpenRouter" (the shortest balance runway).
- **Coloured banner** (Settings option): the hero shows the most urgent item's figure ("30%", or "$6.12") with its label ("Codex · week left"), and the other facts below. With nothing urgent, it shows the lowest item the same way. *(Builder's call: what the hero shows, per this rule.)*
- The spend sentence ("Spent ≈$X today · ≈$Y in December") moves to the top of the Spend tab.

### What's left tab

Order, top to bottom:

1. Offline/stale notice and the attention callouts (`staleOverviewHtml`, `warningsHtml`), as on the Overview now.
2. **Plans**: a section label "Plans", side note "the limit you'll hit first". One row per agent that has a plan with limits: Claude, Codex, OpenCode (only when Go limits exist). OMP has no plan, so it never appears here. Fixed order: Claude, Codex, OpenCode.
3. **Balances**: section label "Balances", side note "at this week's pace". One row per connected account: OpenRouter, then DeepSeek (one row per DeepSeek currency).
4. A quiet footer strip: "Paid this month **$41.20** · Spend ›" (OpenRouter + DeepSeek in USD, ≈ when DeepSeek's share is worked out). Tapping it opens Spend.
5. **Also here**: a quiet muted line at the very bottom for every source that has no row above but still has a details page worth opening: an agent on this machine that is switched off ("Codex · off"), an agent that is on with no usage yet, OpenCode without Go, OMP, and the account not connected ("DeepSeek · not connected"). Each name is a link to its details page, where its Turn on / Connect / empty state lives as today. *(My call, from the review: without it those pages, and their existing checks, would have no way in.)*

A section with no rows is left out. With neither plans nor balances, the tab shows an empty state pointing at Settings.

#### A plan row

```
[logo] Claude  Max 20x                  38% left  ›
       ███████░░░░░░░░░░░░  (drains, identity colour)
       5-hour                       back in 2 h 10 min
       ▬ week 59%, Thu
```

- **Line 1:** logo avatar (`prov-av` with the real logo SVG, identity colour), name, plan in muted text (`a.plan`; left out when unknown), and on the right the big figure "**38%** left" in the tile value type (15px/600, tabular). A chevron marks it as tappable.
- **Bar:** 6px, fill = percent **left**, identity colour; amber at 30% left or less, red at 10% or less. *(Builder's call: thresholds. Today the panel warns at 90% used, which is red here; amber is new.)*
- **Line 3:** which window it is (5-hour, Week, Month) and when it resets: "back in 2 h 10 min" for windows under a day, "resets Mon 09:00" for longer ones (`untilText`/`clockText`).
- **Line 4 (mini):** the plan's other windows as a tiny 28×3px bar and "week 59%, Thu", wrapping if narrow. Left out when there is only one window.
- **Which window leads:** of the active windows with a reported percent, the one with the least left. Tie: the longer window (harder to get back). An inactive window counts as 100% left ("starts with your next message").
- **States:**
  - *Worked out, no percent* (Claude when Anthropic's limits can't be read): no bar and no %. The figure reads "≈ 2 h 10 min" with "until the 5-hour window resets", and a badge "≈ worked out" as on the details page today.
  - *Asking* (Claude while the Keychain prompt waits, OpenCode while Go is asked): a skeleton bar and "Asking Anthropic…" / "Asking OpenCode…".
  - *Couldn't read* (`limitsError`, `go.error`): an amber "limits not read" line; the row still opens details, where Try again is.
  - *Stale*: a reported window older than one hour shows "as of 3 h ago" in line 3.
  - *Reading session files* (`scanning`, no data yet): skeleton row.
- **Accessibility:** the whole row is one button (`data-act="open" data-val="claude"`) with an accessible name like "Claude, Max 20x: 38% left of the 5-hour limit, back in 2 hours 10 minutes. Details." The bar is `role="meter"` with `aria-valuetext="38% left"`.

#### A balance row

```
[logo] OpenRouter                          $18.40  ›
       ████████░░░░░░░░░░░  (runway, identity colour)
       ~12 days left                     $1.53 a day
```

- **Line 1:** logo, name, big figure = money left (`balance.remaining`; DeepSeek `total`, in its currency).
- **Bar:** runway, full at 30 days or more. Amber when "short" (`orShort`/`dsShort`: 3 days or less, or under the low-balance alert), red under a day or when DeepSeek says calls are refused (`available === false`). *(Builder's call: the 30-day scale.)*
- **Line 3:** "~12 days left" (or "No spend in 7 days", or "days left after more history" when unknown, as the tiles say now) and the daily rate "$1.53 a day". With no runway known, no bar.
- **States:** loading (skeleton), key rejected (red "Key rejected", opens details where Replace key is), offline (the figure stays, with "as of 14:02" in line 3), DeepSeek waiting for its first reading ("Waiting for the first reading").

### Spend tab

Everything about money moves here, keeping paid money apart from subscription estimates:

1. **Spend sentence** at the top: "Paid **$1.82** today · **$41.20** in December" (OpenRouter + DeepSeek, ≈ when DeepSeek's share is worked out). Budget warnings show here too.
2. **Paid** card: today and this month for OpenRouter and DeepSeek, one line each with its logo, the monthly budget meter (moved from the Everything card), and "on pace for ~$X". The DeepSeek-in-CNY line as now.
3. **Agents** card: one line per agent with data (Claude, Codex, OpenCode, OMP), logo, today and this month. Claude and Codex are marked "≈ API prices"; OpenCode and OMP "recorded". The note below speaks to each kind separately: "Claude and Codex: what the same use would cost on the API, not your bill. OpenCode and OMP: the cost they recorded; any part that went through your OpenRouter or DeepSeek keys is already in Paid." When OpenCode or OMP spent through your keys, its line adds "≈$0.48 through your keys". *(My call, from the review: OpenCode's and OMP's recorded cost may be real money on other keys, so the card must not call it "not your bill".)*
4. Each line opens that source's details page.

There is no single "Everything" total any more: it added money paid to API-price estimates. *(The owner decided to drop it.)*

### Without an API key

Today the panel is "ready" only when an OpenRouter or DeepSeek key is saved (`status.configured`, `src/worker.ts:111`); otherwise it shows the "Connect an account" screen with no headline or controls. Agents are already read without any account (the scan does not depend on `anyAccount()`), so this is a panel change:

- **Ready** = an account key is saved, **or** at least one agent is on and present on this machine (`state.agents.enabled` and `present`). Until `agents.get` has answered, show the loading skeleton, not the setup screen.
- When ready with no account: the header, controls and both tabs show as usual. What's left has Plans and no Balances section; the bottom "Also here" line lists "OpenRouter · not connected" and "DeepSeek · not connected". Spend shows the Agents card, with a quiet line in place of Paid: "Connect OpenRouter or DeepSeek to see money paid." The ⋯ menu leaves out top-up and CSV items (as now when an account is missing). Refresh re-reads the agents.
- The "Connect an account" setup screen is shown only when there is no account **and** no agent with anything on this machine. Its copy widens to say the panel also reads Claude Code, Codex, OpenCode and OMP when they are on this machine.
- `status.configured` keeps its meaning (an account key is saved). The worker and the protocol do not change. Panel code that checks `configured` to decide whether to load account data keeps doing so; code that uses it to decide whether to show the panel switches to the new "ready" rule.
- The preview mock gets a plans-only scene, and checks cover it: plans-only renders What's left with no Balances, setup shows only with nothing at all.

### Details pages

The current tab bodies, unchanged except:

- the page header (Back, logo, name) replaces the tab bar. The agent cards' screen-reader-only names (`h-ag-*`) can become the visible page title.
- the OpenRouter and DeepSeek account cards (`orCardHtml`, `dsCardHtml`), which now exist only on the Overview, are dropped. Their tiles already repeat on the details pages.

### Visual language

- fishbone tokens throughout (`--fb-*`). Identity colours `--id-*` for logos and bars, amber/red only for status.
- Type: section labels 10px/650 uppercase muted (as `.tile .k`); big figure 15px/650 tabular (as `.tile .v`); lines 11px muted.
- Rows separated by hairlines (`--fb-border`), 9px vertical padding, no card per row. The two sections sit in one `ucard`.
- Bars animate their width over `--fb-dur-enter` with `--fb-ease` when a value changes, not on first paint, and not under `prefers-reduced-motion`.
- Must hold at 280px wide: the plan name wraps under the logo before the big figure shrinks; the mini line wraps.

## Constraints

- The panel is one self-contained file (`panel/index.html`) with a strict CSP: inline styles and scripts only, no external assets.
- `scripts/check-panel.mjs` (160 checks), the unit tests, strict `tsc` and `orca plugin validate` must pass. Checks that assume the seven tabs or the Overview cards are rewritten, not deleted: each old behaviour still checked must be checked in its new place.
- The preview mock (`makeMock`) needs plan windows for Claude, Codex and OpenCode Go and two balances, so the listing screenshots show the new screen. Re-render them (`scripts/media/render.sh`), and update the manifest description, README and the 1.1.0 changelog.
- Nothing is published. Work stays on the `agents` branch.

## Left to the builder

- Code structure within `panel/index.html` (new functions such as `leftHtml`, `planRowHtml`, `balanceRowHtml`, `spendHtml`; where the view state lives).
- Exact copy for empty and error states, following the existing voice (plain, sentence case, says what to do).
- The calls marked *Builder's call* above, within the rules given.

## Decided by the owner after review

- **Plans-only works.** Someone with Claude, Codex or OpenCode Go and no API key gets the full panel: What's left shows their plans, and connecting an account is optional. See "Without an API key" below.
- **No Everything total.** The combined number is dropped. Spend shows Paid and Agents separately and never adds them together.
