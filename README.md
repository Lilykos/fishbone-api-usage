<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="branding/fishbone/wordmark-full-dark.svg">
    <img src="branding/fishbone/wordmark-full.svg" width="368" alt="fishbone API Usage">
  </picture>
</h1>

**What's left on your [OpenRouter](https://openrouter.ai) and [DeepSeek](https://platform.deepseek.com) accounts, what Claude Code and Codex cost and where their limits stand, and one total of everything, in your [Orca](https://orca.dev) sidebar.**

[![Release](https://img.shields.io/github/v/release/Lilykos/fishbone-api-usage?color=5b4fd6)](https://github.com/Lilykos/fishbone-api-usage/releases)
[![Panel checks](https://github.com/Lilykos/fishbone-api-usage/actions/workflows/test.yml/badge.svg)](https://github.com/Lilykos/fishbone-api-usage/actions/workflows/test.yml)
[![Orca](https://img.shields.io/badge/Orca-1.4.274%2B-5b4fd6)](https://orca.dev)
[![License: MIT](https://img.shields.io/badge/license-MIT-5b4fd6)](LICENSE)

</div>

fishbone API Usage shows four things side by side: the money left on your OpenRouter and DeepSeek accounts and how long it lasts, and what Claude Code and Codex cost, with where their 5-hour and weekly limits stand. One total adds up everything.

<img src="images/screenshot-overview.png" alt="Overview: OpenRouter, DeepSeek, Claude Code and Codex cards side by side with balances, limits and spend, and one total of everything underneath">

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

## Claude Code and Codex

Each has its own tab, **Claude** and **Codex**, and a card on the Overview. Both are on by default and have a switch in Settings.

- **What it would cost** at API list prices, per day and per model, from the session files each agent keeps on your machine (`~/.claude` and `~/.codex`). You are most likely on a subscription, so this is "what the same usage would cost on the API", not your bill. Every figure is marked ≈ and says so.
- **Your real limits.** Codex writes its 5-hour and weekly limits into its session files, so those are exact: percent used and the reset time. Claude doesn't, so the plugin asks Anthropic, the way Orca's own usage bar does. It uses the sign-in Claude Code already keeps on your machine (the macOS Keychain item `Claude Code-credentials`, which macOS may ask you to allow, or `~/.claude/.credentials.json`) for one read-only request to `api.anthropic.com/api/oauth/usage`. The sign-in is used for that request and dropped: never saved, logged, shown or sent anywhere else, and never renewed here (Claude Code does that when you use it). If Anthropic can't be asked, the panel says why and shows a 5-hour window worked out from when you sent messages (marked ≈).
- **One total.** The Overview adds OpenRouter, DeepSeek, Claude Code and Codex into a single "Everything" figure, with each source on its own line. It sits at the top of the Overview, and the header repeats it on every tab. The agents' share is an estimate at API prices, and the card says so. The banner's "left" figure and your budget alerts stay about your two accounts, since the agents have no balance.

Only token counts, models and times are read, never message text, and only daily totals are kept. Turning an agent off forgets everything read for it. The first read of a long history takes about a minute; after that only new lines are read.

<img src="images/screenshot-claude.png" alt="The Claude Code tab: real 5-hour and weekly limits, estimated cost, spend per day and models">

<img src="images/screenshot-codex.png" alt="The Codex tab: estimated cost, the 5-hour and weekly limits it reports, and spend per day">

## Features

- One headline: what everything cost today and this month, and anything that needs you (an account running out, offline or refused). What is left on each account is on its card.
- A card per account with balance, today, this month and days left, each marked reported or worked out.
- OpenRouter: spend or tokens by day, the models behind each day, and your keys with their limits.
- DeepSeek: spend per day, the balance trend, and whether it can make calls.
- Today's spend in the status bar, and alerts for low balances and budgets.
- Claude Code and Codex: estimated cost and your real limits and resets, from their local session files and Anthropic.
- One "Everything" total across all four.

## Privacy

Keys stay in Orca's encrypted secret store and never reach the panel. The plugin only sends read-only requests: to OpenRouter and DeepSeek with your keys, and to Anthropic with Claude Code's own sign-in, only to read your Claude limits. Your history stays on your machine. Claude Code and Codex are read from their session files here (token counts, models and times, never message text), and none of that is sent anywhere. Both can be switched off in Settings.

## Credits and licence

The OpenRouter, DeepSeek, Claude Code and Codex logos are from [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT, [licence](branding/logos/LOBEHUB-ICONS-LICENSE.txt)). The marks belong to their owners and are used only to identify those services here; this plugin is not made by or affiliated with any of them. The wordmark is set in [Antonio](https://github.com/googlefonts/antonioFont) by The Antonio Project Authors, under the [SIL Open Font License 1.1](branding/fishbone/ANTONIO-OFL.txt). The plugin is [MIT](LICENSE) licensed.
