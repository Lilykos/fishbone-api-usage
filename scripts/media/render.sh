#!/bin/sh
# Regenerates the listing images in images/ from scripts/media/*.html with headless Chrome. Run from the repo root.
# The panel is the real panel/index.html in its preview mode (see makeMock: #deepseek, #ds-only, #setup, …).
# The plugin icon is branding/fishbone/icon.png, made with the fishbone brand files, not here.
CH="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
shot() { "$CH" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 --virtual-time-budget=8000 "$@" >/dev/null 2>&1; }
R="file://$PWD/scripts/media"
# poster OUT TITLE CAPTION HASH [WIDTH]: one 1600x1000 screenshot, the panel drawn at WIDTH px (default 400).
poster() {
  q=$(node -e 'const [t, c, h, w] = process.argv.slice(1); console.log(new URLSearchParams({ t, c, h, w: w || "400" }).toString())' "$2" "$3" "$4" "$5")
  shot --window-size=1600,1000 --screenshot="images/$1" "$R/shot.html?$q"
}
shot --window-size=1600,1000 --screenshot=images/cover.png "$R/cover.html"
shot --window-size=1280,640 --screenshot=images/social-preview.png "$R/social.html"
poster screenshot-overview.png "Every source, one total" "One total on top, then OpenRouter, DeepSeek, Claude Code, Codex, OpenCode, OMP, Pi and Antigravity, each on its own line." "dark,deepseek,agents,calm" 560
poster screenshot-openrouter.png "OpenRouter, day by day" "Spend for each day, the models behind it, and how long your credits last." "light,deepseek,tab=openrouter,pin=3,scroll=tab-openrouter,calm"
poster screenshot-deepseek.png "DeepSeek, from its balance" "DeepSeek reports only a balance. Its spend is worked out from it and marked ≈." "dark,deepseek,tab=deepseek,calm"
poster screenshot-claude.png "Claude Code, with real limits" "Your real 5-hour and weekly limits, and what the same usage would cost at API prices, per day and per model." "light,deepseek,claude,tab=claude,calm" 440
poster screenshot-opencode.png "OpenCode Go limits" "Your Go 5-hour, weekly and monthly limits, and the cost OpenCode recorded, per day and per model." "light,deepseek,opencode,tab=opencode,calm" 540
poster screenshot-codex.png "Codex, estimated" "Cost at API prices, plus the 5-hour and weekly limits Codex reports, read from your own session files." "dark,deepseek,codex,tab=codex,calm" 440
