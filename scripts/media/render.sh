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
poster screenshot-overview.png "Balances, then agent usage" "Today’s selector filters agent usage. Account balances stay as reported." "dark,deepseek,agents,calm" 380
poster screenshot-claude.png "Claude limits and resets" "Claude reports percent used and reset windows under Plan limits." "light,deepseek,agents,tab=claude,calm" 380 claude-limits
poster screenshot-openrouter.png "OpenRouter account details" "Open an account row from Overview to see its period spend, models and keys." "dark,deepseek,agents,tab=openrouter,calm" 380
poster screenshot-deepseek.png "DeepSeek account details" "DeepSeek spend is worked out from balance changes and marked ≈." "dark,deepseek,agents,tab=deepseek,calm" 380
poster screenshot-opencode.png "OpenCode usage" "Open Plan limits to see available Go windows and their reset times." "light,deepseek,agents,tab=opencode,calm" 380
poster screenshot-codex.png "Codex usage and limits" "Open Plan limits to see Codex's reported 5-hour and weekly windows." "dark,deepseek,agents,tab=codex,calm" 380
