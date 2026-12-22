---
description: Check OpenRouter for new flex routing deals and sync models.json
---
Check OpenRouter for new flex routing deals and audit my `~/.pi/agent/models.json` and `~/.pi/agent/settings.json`.

Use `codemode` to batch these in one step:
1. Run `check-openrouter-flex` via `tools.bash` (script is in `~/.pi/agent/bin/check-openrouter-flex`).
2. Read `~/.pi/agent/models.json` and `~/.pi/agent/settings.json` via `tools.read`.

Then present a concise report with:
1. **Stale / broken flex routes** in `models.json` (configured flex endpoints that are no longer live) and any entries not enforcing strict flex.
2. **New flex deals** not yet in `models.json`, clearly separating:
   - Deals where flex beats *all* standard providers (true savings)
   - Open-weight flex endpoints where another standard provider is cheaper
3. **Ask which models I want to add or remove** before editing any files.

When I confirm changes:
- Enforce strict flex on every model in `models.json`: `samplingParams: { "service_tier": "flex" }`, `compat.openRouterRouting: { "order": ["<flex-tag>"], "allow_fallbacks": false }`, and `maxTokens: 16384`.
- For newly added models, add both the `modelOverrides` entry and the `:floor` custom entry under `providers.openrouter.models` (copying full capabilities from `~/.pi/agent/models-store.json` and setting flex pricing).
- Keep `enabledModels` in `~/.pi/agent/settings.json` synced to the exact models in `models.json`.
- Validate with `pi --list-models openrouter` and remind me to run `/reload`.
