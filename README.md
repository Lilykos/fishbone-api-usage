<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="branding/fishbone/wordmark-full-dark.svg">
    <img src="branding/fishbone/wordmark-full.svg" width="368" alt="fishbone API Usage">
  </picture>
</h1>

**See provider balances, coding-agent usage and plan limits in your [Orca](https://orca.dev) sidebar.**

[![Release](https://img.shields.io/github/v/release/Lilykos/fishbone-api-usage?color=5b4fd6)](https://github.com/Lilykos/fishbone-api-usage/releases)
[![Panel checks](https://github.com/Lilykos/fishbone-api-usage/actions/workflows/test.yml/badge.svg)](https://github.com/Lilykos/fishbone-api-usage/actions/workflows/test.yml)
[![Orca](https://img.shields.io/badge/Orca-1.4.274%2B-5b4fd6)](https://orca.dev)
[![License: MIT](https://img.shields.io/badge/license-MIT-5b4fd6)](LICENSE)

</div>

The Overview puts current OpenRouter and DeepSeek balances first, followed by the selected-period usage for each coding agent. Choose Today, 7D, 30D, This month or All to filter agent usage. Balances stay current. Account funds and agent totals are separate because agent usage may already be included in provider account spend.

<img src="images/screenshot-overview.png" alt="Narrow dark Overview with OpenRouter and DeepSeek balances above the Today selector and six coding-agent usage rows">

## Install

Needs Orca 1.4.274 or later.

1. Run `orca plugin install Lilykos/fishbone-api-usage` and approve what it can access.
2. Open the panel. Local coding agents work without an API account; connect either account if you want its balance and details.
   - OpenRouter needs a **management key** (OpenRouter Settings › Management Keys).
   - DeepSeek needs an **API key**.

Coming from OpenRouter Usage? fishbone API Usage is a separate plugin, so it starts with its own keys, settings and history: connect your accounts again. You can keep both installed or remove the old one.

## What each provider reports

| | OpenRouter | DeepSeek |
|---|---|---|
| Balance | Reported | Reported |
| Spend today and this month | Reported | Worked out (≈) |
| Spend by day, models, tokens | Reported | No |
| API keys and their limits | Reported | No |
| Days left | Worked out (~) | Worked out (~) |

DeepSeek reports only its balance. Its spend is worked out from how the balance drops between readings, and marked ≈. Its all-time figure covers the retained daily records, up to 120 recorded days.

OpenRouter's all-time figure is a lower bound: it uses the larger of retained activity and current key totals, because either can omit older usage.

<table>
  <tr>
    <td width="50%"><img src="images/screenshot-openrouter.png" alt="Dark OpenRouter account details opened from its Overview balance row, with reported balance, period spend, models and keys"><br><sub><b>OpenRouter account details</b></sub></td>
    <td width="50%"><img src="images/screenshot-deepseek.png" alt="Dark DeepSeek account details opened from its Overview balance row, with balance and estimated spend marked approximately"><br><sub><b>DeepSeek account details</b></sub></td>
  </tr>
</table>

Select an account or agent row to see its details. Use **Back** to return to Overview. **More** opens Balance and Settings. Balance groups account funds and available agent plan limits. Expand **Plan limits** to see remaining percentages and reset windows.

<img src="images/screenshot-claude.png" alt="Light Claude Code detail page with Plan limits expanded, showing percentages used and reset windows">

## Coding agents

Claude Code, Codex, OpenCode, OMP, Pi and Antigravity each have a usage row on the Overview (only when available on your machine). Select a row to open that agent's details. All are on by default. Turn a source off in Settings to hide it and exclude it from usage totals, budgets and alerts. A period control (Today, 7D, 30D, This month, All) filters agent usage.

- **What it cost.** Claude Code and Codex are the tokens priced at API list prices, from the session files they keep (`~/.claude`, `~/.codex`): "what the same usage would cost on the API", not your subscription bill, marked ≈. OpenCode (its database, `~/.local/share/opencode`), OMP (`~/.omp/agent/sessions`) and Pi (`~/.pi/agent/sessions`) record costs themselves; Pi and OMP are counted separately.
- **Antigravity token usage.** Antigravity's CLI keeps each conversation in its own database (`~/.gemini/antigravity-cli/conversations`). The plugin reads those read-only and takes only each response's model, time and token counts, never message text. Its models have no public price, so Antigravity shows tokens per day and per model and adds nothing to dollar usage. It reports no limits.
- **Your plan and your real limits.** Codex writes its 5-hour and weekly limits and plan into its session files, so those are exact. For Claude the plugin asks Anthropic, the way Orca's own usage bar does, using the sign-in Claude Code already keeps on your machine (the macOS Keychain item `Claude Code-credentials`, which macOS may ask you to allow, or `~/.claude/.credentials.json`) for one read-only request to `api.anthropic.com/api/oauth/usage`. That sign-in also names your plan. It is used for that request and dropped: never saved, logged, shown or sent anywhere else, and never renewed here. If Anthropic can't be asked, the panel says why and shows a 5-hour window worked out from your messages (≈).
- **OpenCode Go.** With a Go subscription, OpenCode details show your 5-hour, weekly and monthly limits with percent used and reset times, from OpenCode's documented usage endpoint (`opencode.ai/inference/go/v1/usage`). It uses the sign-in OpenCode already keeps on this machine (in its database, or `auth.json`) for that one request, the way Orca's own usage bar does for Claude. The sign-in is never saved, logged, shown or renewed.
- **Spend by agent.** Each agent's usage is shown separately. Agent usage can overlap with spend reported by OpenRouter or DeepSeek, so account spend and agent totals are not added together.
- **Balances and plan limits.** The Overview shows account balances. Open a balance row for provider details, or use More → Balance to see accounts and plan limits together. Expand Plan limits to find remaining percentages and reset windows. Changing the period leaves reported balances unchanged.

The plugin reads usage fields, never message text. Its local agent cache also keeps file bookmarks (hashed paths and read cursors), 32-bit deduplication hashes for about 72 hours, Claude minute-level totals for up to 26 hours, Codex limit data, and OpenCode recovery records. New cache files are owner-readable and owner-writable on POSIX; existing user-selected directory permissions are left as they are. Turning an agent off removes its totals and bookmarks from the shared agent cache; shared recent deduplication hashes can remain until they expire, and an agent generation counter can remain. Turning it back on rereads available source files, but totals from source sessions that have since disappeared cannot be rebuilt.

Claude Code, Codex and Antigravity daily totals are kept for up to 120 days. OpenCode, OMP and Pi daily totals currently have no age limit. OpenCode also retains exact message IDs as identity records for folded history; those IDs do not currently expire. It keeps per-message usage details for up to 30 days and at most 4,000 messages on seeded days (whichever limit folds a message first); older or excess detail is folded into daily/model totals. Messages on days not yet seeded can remain detailed until a later scan seeds the day. This is recovery metadata, not message text.

OpenCode's folded identity records let it recognize duplicate copies and replace a folded contribution if a changed copy returns. Older cache formats may have daily aggregates without the per-message details or update metadata needed for that repair. Those older details cannot be reconstructed after the source row disappears. A local cache deletion or source-session deletion can therefore make some historical detail unrecoverable; surviving source files can be scanned again, but missing sessions cannot.

The first read of a long history takes about a minute; after that only new lines are read.

<img src="images/screenshot-codex.png" alt="Codex usage details with its estimated cost and the Plan limits section collapsed">

<img src="images/screenshot-opencode.png" alt="OpenCode usage details in light theme, with its recorded cost, model breakdown and collapsed Plan limits section">

## Features

- Harness spend for the selected period, with recorded costs and API-price estimates identified.
- Balances on Overview, with account details from each row and account balances plus plan limits under More → Balance.
- OpenRouter: spend or tokens by day, the models behind each day, and your keys with their limits.
- DeepSeek: spend per day, the balance trend, and whether it can make calls.
- Alerts for low balances and budgets.
- Claude Code, Codex, OpenCode, OMP and Pi: per-harness cost and usage, with available plan limits and resets. Antigravity: tokens per day and per model.
- A period selector that filters agent usage while keeping balances unchanged.

## Privacy

Keys stay in Orca's encrypted secret store and never reach the panel. The plugin sends read-only requests to OpenRouter and DeepSeek with their keys, and to OpenCode and Anthropic with the sign-ins those apps already keep here, only to read limits. It does not send coding-agent usage history to any provider. Agent data is read from local source files and stored as JSON in the plugin cache directory: `~/Library/Caches/fishbone-api-usage` on macOS, `%LOCALAPPDATA%\fishbone-api-usage` on Windows (or the system temporary directory if `LOCALAPPDATA` is unavailable), and `$XDG_CACHE_HOME/fishbone-api-usage` or `~/.cache/fishbone-api-usage` on Linux. `FISHBONE_STATE_DIR` can select a different directory. The cache includes daily/model totals, token counts, times and recorded costs, plus the recovery and identity data described above; it never includes message text. Account histories are stored in the same directory in `openrouter-account.json` and `deepseek-snapshots.json`. New files and app-created directories use owner-only permissions on POSIX. Existing directories, including a user-selected cache directory, keep their permissions.

Hiding OpenRouter or DeepSeek in Settings only hides it from the panel and totals; its key remains saved and readings continue. Disconnecting deletes the key and its local cache. Reconnecting starts from what the provider can report then; data no longer available there cannot be recovered. Replacing an account key clears the previous account's cache. DeepSeek daily records cover up to 120 days; its balance snapshots cover up to 35 days and 3,000 readings. OpenRouter daily activity records are retained up to 400 days, while balance snapshots cover up to 35 days and 3,000 readings. Disconnecting DeepSeek erases its locally derived balance history, which cannot be rebuilt from a new balance alone. Each coding agent can also be switched off in Settings; that removes its cached totals and bookmarks, and later scans can recover only from source files that still exist.

## Credits and licence

The OpenRouter, DeepSeek, Claude Code, Codex and OpenCode logos are from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT, [licence](branding/logos/LOBEHUB-ICONS-LICENSE.txt)); the OMP mark is a simple π and the Antigravity mark a simple arch, both drawn for this plugin. The marks belong to their owners and are used only to identify those services here; this plugin is not made by or affiliated with any of them. The wordmark is set in [Antonio](https://github.com/googlefonts/antonioFont) by The Antonio Project Authors, under the [SIL Open Font License 1.1](branding/fishbone/ANTONIO-OFL.txt). The plugin is [MIT](LICENSE) licensed.
