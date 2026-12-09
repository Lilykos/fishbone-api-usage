# Changelog

## Unreleased

- **A switch for every source.** Settings opens with "Show in the panel": OpenRouter, DeepSeek, Claude Code, Codex, OpenCode and OMP, each with its logo and a switch. A source that is off has no tab and no card, is not in the header or the Everything total, and is left out of every alert and budget. OpenRouter and DeepSeek keep their key and keep being read quietly, so switching one back on loses nothing; an agent that is off is not read and what was read for it is forgotten, as before. With everything off, the Overview says so and opens Settings. The agent tabs' own "Turn on" and "Turn off" buttons are gone: Settings is the one place.
- **Today, 7D, 30D and All for every source.** A control at the top of the Overview sets the period for the Everything card, each source's line in it and each source's card (spend, plus tokens for agents). 7D and 30D count today and the days before it. Every details page shows today, 7 days, 30 days, this month and all time at once, with the agents' tokens beside them. OpenRouter's all time is at least the larger of retained activity and current key totals; DeepSeek's covers its retained daily records (up to 120 recorded days); Claude Code and Codex keep about 120 days, and their all time says since when.
- Agent-only setups can use the panel without connecting an account. Agent spend counts in full, so the total may overlap with account spend.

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
