#!/bin/sh
# Regenerates the listing images in images/ from scripts/media/*.html with headless Chrome. Run from the repo root.
# The panel is the real panel/index.html in its preview mode (see makeMock: #deepseek, #ds-only, #setup, …).
# The plugin icon is branding/fishbone/icon.png, made with the fishbone brand files, not here.
CH="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
shot() { "$CH" --headless=new --disable-gpu --hide-scrollbars --allow-file-access-from-files --force-device-scale-factor=1 --virtual-time-budget=8000 "$@" >/dev/null 2>&1; }
R="file://$PWD/scripts/media"
# poster OUT TITLE CAPTION HASH [WIDTH] [OPEN]: one 1600x1000 screenshot, the panel drawn at WIDTH px (default 380).
poster() {
  q=$(node -e 'const [t, c, h, w, o] = process.argv.slice(1); console.log(new URLSearchParams({ t, c, h, w: w || "380", o: o || "" }).toString())' "$2" "$3" "$4" "$5" "$6")
  shot --window-size=1600,1000 --screenshot="images/$1" "$R/shot.html?$q"
}
shot --window-size=1600,1000 --screenshot=images/cover.png "$R/cover.html"
shot --window-size=1280,640 --screenshot=images/social-preview.png "$R/social.html"
poster screenshot-overview.png "Balances and usage" "Change the period to compare agent costs. Your balances stay current." "dark,deepseek,agents,calm" 380
poster screenshot-claude.png "Claude limits" "See how much of each limit you’ve used and when it resets." "light,deepseek,agents,tab=claude,calm" 380 claude-limits
poster screenshot-openrouter.png "OpenRouter" "Check your balance and explore spending by model and API key." "dark,deepseek,agents,tab=openrouter,calm" 380
poster screenshot-deepseek.png "DeepSeek" "Track your balance and estimated spending between readings." "dark,deepseek,agents,tab=deepseek,calm" 380
poster screenshot-opencode.png "OpenCode" "Review recorded costs by model and expand Plan limits for Go resets." "light,deepseek,agents,tab=opencode,calm" 380
poster screenshot-codex.png "Codex" "Compare estimated costs by model and check your remaining limits." "dark,deepseek,agents,tab=codex,calm" 380
