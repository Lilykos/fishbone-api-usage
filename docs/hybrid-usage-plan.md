# Hybrid usage and balances plan

The panel has two questions: what each coding harness used, and what remains on provider accounts and plans. A harness's recorded or API-price-estimated cost counts in full in the spend view, including use through a provider account. It is not necessarily the user's bill. Provider account spend is not added to that harness total.

## Work items

### 1. Harness spend and timeframes

Show one full-width row or card per enabled, installed harness, with its facts grouped inside compact boxes. Include Claude Code, Codex, OpenCode, Pi and OMP separately. A single Today / 7D / 30D / This month / All selector drives the total and each harness's figures. Amounts share stable alignment independent of their length. Mark API-price estimates, recorded costs, unpriced usage and incomplete histories honestly. Hidden harnesses do not contribute.

Acceptance: changing a period updates every amount; December and other month names do not remain as a fixed second figure; switching sources off removes their figures and contribution; existing source details remain reachable; it works at narrow sidebar widths.

### 2. Pi as a distinct harness

Read Pi's own session directory independently of OMP. Use its recorded usage and costs, preserve existing OMP data and scan cursors, migrate old saved states, and ensure deduplication cannot suppress distinct harnesses. The source switch controls reading, visibility and deletion of its own cached data.

Acceptance: Pi and OMP can both be discovered and counted independently; existing stored state upgrades without errors or unrelated data loss; tests cover parsing, incremental scans and toggles.

### 3. Provider leftovers

A separate view groups provider account balances and plan limits, with actual reported values, estimated runway and reset times when available. Sources remain individually navigable. No aggregate mixes balances, plan usage and harness cost. Unknown or inferred limits are labelled; they never receive fabricated percentages.

Acceptance: enabled OpenRouter and DeepSeek balances appear independently; available Claude, Codex and OpenCode limits and resets appear under plans; disabled sources disappear; loading, offline, unavailable and empty states remain understandable.

### 4. Trends and model breakdowns

Prioritize harness-level time trends and model breakdowns for replacing Usage Insights. Retain separate dimensions for harness, UTC day and model so a selected period can drive both figures. Expose tokens and costs with their provenance and known history boundaries. Avoid introducing project, machine or transcript-content access merely to render these summaries.

Acceptance: a selected harness and timeframe produce a daily trend and model totals consistent with that harness's period total; empty and partially scanned history is identified; unknown pricing remains visible; tests cover period boundaries and no double counting.

### 5. Later Usage Insights parity

Assess 90-day/custom ranges, token mix and cache filters, activity calendar, projects/worktrees, sessions/turns, machines and remote sources against real user needs after trends and model breakdowns. These features require additional source dimensions, retention, privacy choices or capabilities; they are not implied by the first four items. Preserve the installed Usage Insights plugin and its data throughout migration.
