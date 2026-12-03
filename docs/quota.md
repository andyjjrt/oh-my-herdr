# Quota

Nobody likes watching a wave stall halfway through because a subscription hit its rate limit. Before dispatching any task, `oh-my-herdr` checks how much quota each provider has used and automatically routes around any provider that's nearly full — picking the first profile in the category's list that still has room.

![Quota check flow before dispatch](../assets/diagrams/quota-flow.svg)

---

## Settings

Configure quota behavior under `"quota"` in your `config.json`:

```jsonc
"quota": {
  "enabled": true,
  "threshold": 95,          // treat a provider as exhausted once any window reaches this %
  "cache_seconds": 120,     // reuse readings for this many seconds
  "on_unknown": "allow",    // "allow" or "block" if a usage check fails
  "providers": {
    "opencode-go": { "enabled": false },                       // disable checks for one provider
    "openrouter": "~/.config/oh-my-herdr/quota/openrouter.sh"  // custom provider script (see below)
  }
}
```

- Run `/omh quota` anytime to see live usage across every provider.
- Run `/omh check` to see which provider each profile bills. It reuses readings younger than `cache_seconds`.
- `/omh quota` always fetches fresh readings, bypassing `cache_seconds` — except for a provider that just answered **HTTP 429**, which is left alone for 5 minutes.
- **A failed reading keeps the last good one.** If a provider's check fails (a 429, a network error) and a good reading less than an hour old exists, that reading stays in use, marked *stale* in `/omh quota` with the error and the time of the next try. With nothing to fall back on, the provider is **unknown** and `on_unknown` decides.

---

## Built-in providers

`oh-my-herdr` knows how to read usage from three providers out of the box:

| Provider | What it reads | Where credentials come from | Auto-matched profiles |
| --- | --- | --- | --- |
| `claude` | Anthropic's usage endpoint (5-hour, 7-day, and per-model windows) | Claude Code login (`~/.claude/.credentials.json`) or `CLAUDE_CODE_OAUTH_TOKEN` | `agent: "claude"`, all Claude subagent profiles, or `--provider anthropic` |
| `opencode-go` | OpenCode Go's usage endpoint (rolling, weekly, monthly) | `OPENCODE_GO_API_KEY` / `OPENCODE_API_KEY`, or `auth.json` from `senpi`, `pi`, or OpenCode | `--provider opencode-go` in profile `args` |
| `agy` | `agy usage --json` (weekly and 5-hour buckets per model group; `used % = 1 − remaining`) | Your `agy` login (handled by the CLI itself) | `agent: "agy"` |

**Per-model windows:** Model-specific windows only affect matching profiles — for example, Claude's `7d-opus` window only counts against Opus profiles. Similarly, when `agy usage` returns multiple model groups, each group's buckets only apply to models whose name starts with that group's first word (e.g. `Gemini Models` → `gemini-…`). The `/omh quota` table lists every window, named `<group>-<window>` (`gemini-5h`, `claude-weekly`), and marks a provider exhausted when any of them is.

---

## Adding your own provider

You can track quota for any other provider with a small **shell command** that prints the percentage used. Register it under `quota.providers`, then point your profile's `"quota"` field to that name:

```jsonc
"quota": {
  "providers": {
    "openrouter": "~/.config/oh-my-herdr/quota/openrouter.sh"
  }
},
"profiles": {
  "or-qwen": {
    "agent": "senpi",
    "family": "qwen",
    "quota": "openrouter",
    "args": ["--provider", "openrouter", "--model", "qwen3-coder"]
  }
}
```

### Expected output format

Your command can print either a single percentage number, or a JSON object with one percentage per window:

```text
42
```

```json
{ "daily": 42, "weekly": 9 }
```

### Example: OpenRouter credits

Keep your API keys in your shell environment or script — never in `config.json`. (Double-check the exact response fields against your provider's API docs.)

```sh
#!/bin/sh
# ~/.config/oh-my-herdr/quota/openrouter.sh
curl -fsS -H "Authorization: Bearer $OPENROUTER_API_KEY" https://openrouter.ai/api/v1/credits |
  jq '.data | {credits: (100 * .total_usage / .total_credits)}'
```

### How custom commands are handled

| Situation | Result |
| --- | --- |
| Any window is `>= threshold` (`100` = fully used) | Marked **exhausted** — routing skips this provider's profiles. |
| Command exits non-zero, times out (> 15 s), or prints invalid output | Marked **unknown** (first line of stderr is shown as the reason); `on_unknown` decides whether to allow or block. |
| Profile's `quota` names a provider with no command | Flagged as an issue by `/omh check`. |
| Profile sets `"quota": null` | Quota checks are skipped for that profile. |

Commands run through `sh -c`, so `~` and environment variables work as expected. Results are cached using `cache_seconds` just like built-in providers, and refreshed live on `/omh quota`.

---

## Fallback without a usage check

Even if a provider has no quota script (or has `"quota": null`), you're still covered after the fact: if a worker hits a rate limit on screen (`usage limit`, `429`, etc.), `oh-my-herdr` diagnoses it as `quota-exhausted` and wakes the lead to re-dispatch the task to a different profile.
