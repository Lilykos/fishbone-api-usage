<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="branding/fishbone/wordmark-full-dark.svg">
    <img src="branding/fishbone/wordmark-full.svg" width="368" alt="fishbone API Usage">
  </picture>
</h1>

**What's left on your [OpenRouter](https://openrouter.ai) and [DeepSeek](https://platform.deepseek.com) accounts, and how long it lasts, in your [Orca](https://orca.dev) sidebar.**

[![Release](https://img.shields.io/github/v/release/Lilykos/fishbone-api-usage?color=5b4fd6)](https://github.com/Lilykos/fishbone-api-usage/releases)
[![Panel checks](https://github.com/Lilykos/fishbone-api-usage/actions/workflows/test.yml/badge.svg)](https://github.com/Lilykos/fishbone-api-usage/actions/workflows/test.yml)
[![Orca](https://img.shields.io/badge/Orca-1.4.274%2B-5b4fd6)](https://orca.dev)
[![License: MIT](https://img.shields.io/badge/license-MIT-5b4fd6)](LICENSE)

</div>

fishbone API Usage shows OpenRouter and DeepSeek side by side: the money left on each account, and how long it lasts at your current spend. Optionally, it also estimates what Claude Code and Codex cost and when their limits reset.

<img src="images/screenshot-overview.png" alt="Overview: $45.84 left across 2 accounts, with OpenRouter and DeepSeek cards side by side showing balance, today, this month and days left">

## Install

Needs Orca 1.4.274 or later.

1. Run `orca plugin install Lilykos/fishbone-api-usage` and approve what it can access.
2. Open the panel and connect an account. Either one is enough; you can add the other later.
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

DeepSeek reports only its balance. Its spend is worked out from how the balance drops between readings, and marked ≈.

<table>
  <tr>
    <td width="50%"><img src="images/screenshot-openrouter.png" alt="The OpenRouter tab: balance and spend, a 30-day spend chart with one day selected, and that day's models"><br><sub><b>OpenRouter, day by day</b></sub></td>
    <td width="50%"><img src="images/screenshot-deepseek.png" alt="The DeepSeek tab: balance, spend worked out from it and marked ≈, and spend per day for 14 days"><br><sub><b>DeepSeek, from its balance</b></sub></td>
  </tr>
</table>

## Claude Code and Codex (optional)

Each has its own tab, **Claude** and **Codex**, and its own switch (on the tab, or in Settings). Turn one on and the plugin reads the session files that agent keeps on your machine (`~/.claude` or `~/.codex`), and only that agent's. From their token counts it works out, per day and per model:

- **What it would cost** at API list prices. You are most likely on a subscription, so this is "what the same usage would cost on the API", not your bill. Every figure is marked ≈ and the tab says so.
- **When the limits reset.** Codex reports its 5-hour and weekly limits in its session files, so those are exact: percent used and the reset time. Claude doesn't write its limits into its session files, so by default its 5-hour window is worked out from when you sent messages (marked ≈) and its weekly limit isn't shown. For the real ones, switch on **Show my real limits** on the Claude tab: see below.

**Claude's real limits (a second, separate switch).** Orca's own usage bar asks Anthropic for your 5-hour and weekly limits, and the plugin can do the same. It uses the sign-in Claude Code already keeps on your machine (the macOS Keychain item `Claude Code-credentials`, which macOS asks you to allow, or `~/.claude/.credentials.json`) to make one read-only request to `api.anthropic.com/api/oauth/usage`. The sign-in is used for that request and dropped: it is never saved, logged, shown or sent anywhere else, and the plugin never renews it (Claude Code does that when you use it). It is off until you turn it on, and if anything fails you keep the worked-out window.

Both agents are off until you turn them on, each on its own. It reads only token counts, models and times, never message text, keeps only daily totals, and sends nothing anywhere. Turning it off forgets everything it read. The first read of a long history takes about a minute; after that only new lines are read.

<img src="images/screenshot-claude.png" alt="The Claude Code tab: estimated cost, its 5-hour window and when it resets, spend per day and models">

<img src="images/screenshot-codex.png" alt="The Codex tab: estimated cost, the 5-hour and weekly limits it reports, and spend per day">

## Features

- One headline: the money left across your accounts, and the shorter runway.
- A card per account with balance, today, this month and days left, each marked reported or worked out.
- OpenRouter: spend or tokens by day, the models behind each day, and your keys with their limits.
- DeepSeek: spend per day, the balance trend, and whether it can make calls.
- Today's spend in the status bar, and alerts for low balances and budgets.
- Claude Code and Codex: estimated cost and limit resets from their local session files (off by default).

## Privacy

Keys stay in Orca's encrypted secret store and never reach the panel. The plugin only sends read-only requests, to OpenRouter and DeepSeek (and to Anthropic, only if you switch on Claude's real limits). Your history stays on your machine. If you turn on Claude Code and Codex, it also reads their session files on this machine (token counts, models and times, never message text) and sends none of it anywhere. The one exception is the optional **Show my real limits** switch for Claude, which sends Claude Code's own sign-in to Anthropic, and only to Anthropic, to read your limits.

## Credits and licence

The OpenRouter, DeepSeek, Claude Code and Codex logos are from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT, [licence](branding/logos/LOBEHUB-ICONS-LICENSE.txt)). The marks belong to their owners and are used only to identify those services here; this plugin is not made by or affiliated with any of them. The wordmark is set in [Antonio](https://github.com/googlefonts/antonioFont) by The Antonio Project Authors, under the [SIL Open Font License 1.1](branding/fishbone/ANTONIO-OFL.txt). The plugin is [MIT](LICENSE) licensed.
