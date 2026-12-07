# Changelog

## 1.1.0

- **Claude Code and Codex, estimated.** Two new tabs, **Claude** and **Codex**, each with its own switch (off until you turn it on). Each reads only the session files of its own agent on your machine and shows: what the tokens would cost at API list prices today, over 7 days and this month, spend per day, and the models behind it. Costs are estimates, marked ≈, not your subscription bill.
- **Limit resets.** Codex reports its 5-hour and weekly limits in its session files, so those show exactly: percent used and when they reset. Claude doesn't share its limits with your machine, so its 5-hour window is worked out from when you sent messages (marked ≈); its weekly limit isn't shown.
- **Claude's real limits (optional, separate switch).** On the Claude tab, **Show my real limits** asks Anthropic for your actual 5-hour and weekly limits (percent used and reset time, plus what you spent in the 5-hour window), the way Orca's own usage bar does. It uses the sign-in Claude Code keeps on your machine, which macOS asks you to allow, for one read-only request to `api.anthropic.com`. The sign-in is never saved, logged, shown or renewed, and if it fails the worked-out window stays.
- The Overview gets one short line for each agent that is on (click it to open its tab), kept apart from the money totals so estimates are never added to real balances.
- Only token counts, models and times are read, never message text, and nothing leaves your machine. Turning an agent off, in Settings or on its tab, forgets what was read for it.
- The first read of a long history takes about a minute in the background; after that only new lines are read.
- The preview data no longer depends on the day of the week, so the panel checks give the same answer every day.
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
