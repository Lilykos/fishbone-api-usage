# Changelog

## 1.3.2

- Added the [plugin website and video tour](https://lilykos.github.io/fishbone-api-usage/) to the marketplace description and manifest homepage. Plugin behavior and permissions are unchanged.

## 1.3.1

- Restored agent tabs alongside Overview. Select a balance on Overview for account details, or open an agent tab for plan limits and reset times. Old Balance links open Overview.
- The default header keeps the controls and account alerts. Agent usage shows the selected period’s total, token counts and shares.

## 1.3.0

- **A clearer Overview.** Account balances appear before the period-filtered agent usage. Open account or agent details from their rows, and find reset windows under Plan limits. Changing the period filters usage and leaves reported balances unchanged. Account funds stay separate from agent totals.

## 1.2.0

- **Antigravity.** A tab, a line on the Overview and a switch in Settings for Antigravity's CLI, read-only from the conversation databases it keeps in `~/.gemini/antigravity-cli/conversations`. Only each response's model, time and token counts are read, never message text, and each response counts once, even in a copied conversation. Its models have no public price, so it shows tokens (per day and per model, for the chosen period) and adds nothing to the dollar total. It reports no limits.
- **Spend by agent, one line each, and a Balance tab.** The Overview is the total and one line per coding agent (tokens, spend for the chosen period, share), each opening that agent's tab. The tabs are Overview, Balance and the agents; OpenRouter and DeepSeek are no longer tabs, and their pages open from their rows under Balance, which also shows plan limits and resets. An agent's tab shows the chosen period only (spend and tokens), its limits, a trend when the period spans more than one day, and its models for that period.
- **OpenRouter and DeepSeek follow the period too.** Their pages have the same Today, 7D, 30D, This month and All control, and one Spend figure for it. OpenRouter's chart, models, token mix and keys no longer have ranges of their own: they cover the chosen period, counted like the figure (7D is today and the 6 days before it, today's part from key totals), so the chart's total and Spend agree. On All the chart totals retained activity plus today, so it can sit below lifetime key totals shown as Spend. On Today there is no one-bar chart, and Models says OpenRouter splits a day by model once it ends. The spend comparison sets full days against as many full days before them. DeepSeek's per-day bars cover the chosen period from every retained day, not a fixed 14. CSV exports use the same days.
- **A calmer Overview and Settings.** Source figures share period headings and one-line layouts, and calculation details can be expanded when needed. The narrow sidebar keeps source names readable, and Settings uses shorter descriptions.
- **A switch for every source.** Settings opens with "Show in the panel": OpenRouter, DeepSeek, Claude Code, Codex, OpenCode, OMP, Pi and Antigravity, each with its logo and a switch. A source that is off has no tab and no line, is not in the header or the Everything total, and is left out of every alert and budget. OpenRouter and DeepSeek keep their key and keep being read quietly, so switching one back on loses nothing; an agent that is off is not read and what was read for it is forgotten, as before. With everything off, the Overview says so and opens Settings. The agent tabs' own "Turn on" and "Turn off" buttons are gone: Settings is the one place.
- **Today, 7D, 30D, This month and All for every source.** A control at the top of the Overview sets the period for the Everything card, each source's line in it (spend, plus tokens for agents). 7D and 30D count today and the days before it. Every page follows the same control: an agent's tab, and OpenRouter's and DeepSeek's pages, show the chosen period only. OpenRouter's all time is at least the larger of retained activity and current key totals; DeepSeek's covers its retained daily records (up to 120 recorded days); Claude Code and Codex keep about 120 days, and their all time says since when.
- Agent-only setups can use the panel without connecting an account. Agent spend counts in full, so the total may overlap with account spend.
- **One aggregation engine for agent figures.** An agent's overview and its retained-history details now come from the same fold of the stored days, so a model's cost is the sum of the per-row costs in both places. Where those used to round apart (many days of small costs, Claude and Codex estimates), the figures now agree; a period total can shift by a few ten-thousandths of a dollar, and by more when many small rows were previously repriced together.
- **Independent account refreshes.** OpenRouter and DeepSeek update separately. Each shows when its balance was last read. After midnight UTC, yesterday’s daily spend stays out of today’s figures, alerts and CSV exports.
- **Local history.** Account and agent histories move to private local files to avoid Orca storage limits. Reconnecting the same DeepSeek key preserves its readings. See the [README](README.md) for retention and recovery details.
- **More reliable scan recovery.** Interrupted scans save recent duplicate checks alongside totals and file positions.
- **OpenCode accounting.** New messages add to retained spend even when older messages disappear. Recent detail is compacted after 30 days or 4,000 messages. Identity records grow with history. Older caches may lack the information needed to correct a previously compacted message after an edit.

## 1.1.0

- **Claude Code, Codex, OpenCode and OMP.** A tab for each (shown only if it is on your machine) and a card for each on the Overview. Each shows what it cost (today, 7 days, this month, spend per day, models) and its plan, in tile type on the right. Claude Code and Codex are estimates at API list prices (≈); OpenCode and OMP write each message's cost themselves, so theirs is as recorded. All are on by default, each with a switch in Settings.
- **Your real limits.** Codex reports its 5-hour and weekly limits in its session files, so those show exactly. For Claude the plugin asks Anthropic, the way Orca's own usage bar does, using the sign-in Claude Code keeps on your machine (macOS may ask before the Keychain is read) for one read-only request to `api.anthropic.com`. The sign-in is never saved, logged, shown or renewed. If Anthropic can't be asked, the panel says why and shows a 5-hour window worked out from your messages.
- **OpenCode Go limits.** With a Go subscription, the OpenCode tab shows your 5-hour, weekly and monthly limits with percent used and resets, from OpenCode's documented usage endpoint. Nothing to paste: the plugin uses the sign-in OpenCode keeps on your machine for one read-only request to `opencode.ai`. The sign-in is never saved, logged, shown or renewed; if it has expired the panel says to use OpenCode once.
- **Spend split by agent.** OpenCode and OMP say which provider each message went to. What went through your OpenRouter or DeepSeek keys is shown on the agent's tab and left out of the Everything total, because it is already in those accounts.
- **One total of everything.** The top of the Overview is an "Everything" card that adds every source, with each source on its own line, above a card for each. The header now says what everything cost today and this month (no balance pill): what is left on each account is on its card, and the header only adds what needs you. Budget alerts stay about your two accounts. The Claude and Codex tabs no longer repeat the agent's name inside the panel.
- Only token counts, models and times are read, never message text. Turning an agent off forgets what was read for it.
- The first read of a long history takes about a minute in the background; after that only new lines are read.
- The preview data no longer depends on the day of the week, so the panel checks give the same answer every day.
- **No status bar item.** The "API Usage" item at the bottom of Orca, and its switch in Settings, are gone; the panel and its header say the same. Alerts still arrive as notifications. The sidebar can still be toggled from the command palette.
- No new permissions.

## 1.0.1

- **A clearer listing.** The cover shows the name at the same size as the other fishbone plugins, with a plainer line about what the plugin does.

## 1.0.0

The first release of fishbone API Usage: your OpenRouter and DeepSeek balances, spend and days left, in Orca's sidebar.

- **Either account is enough.** Setup offers OpenRouter and DeepSeek side by side, and each one works on its own.
- **One headline.** How much is left across your accounts, and the shorter runway. Dollars and yuan are never added together.
- **Overview, OpenRouter and DeepSeek tabs.** The Overview has one card per account. OpenRouter holds the spend chart, models and keys. DeepSeek shows what its balance tells you, with worked-out figures marked ≈.
- **Settings in the ⋯ menu**, with both accounts listed the same way. Budgets, alerts and the status bar count both accounts.
- Clear loading, empty, error and offline states. Works with the keyboard, and from a 220px sidebar up.
- Follows Orca's light and dark themes.
- Permissions: its own storage, secrets and settings, and desktop notifications. It makes read-only requests to OpenRouter and DeepSeek.

This is a separate plugin from OpenRouter Usage, with its own keys, settings and history.
