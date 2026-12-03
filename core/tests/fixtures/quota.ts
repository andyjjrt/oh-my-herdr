// Usage API responses captured 2026-11-14, cut down to the fields the parsers read (no account
// identifiers; the Claude response's other fields are left out).
export const CLAUDE_USAGE = {
  "five_hour": { "utilization": 29.0, "resets_at": "2026-11-13T20:20:00.208789+00:00" },
  "seven_day": { "utilization": 4.0, "resets_at": "2026-11-20T12:00:00.208812+00:00" },
  "seven_day_opus": null,
  "seven_day_sonnet": null,
  "limits": [
    { "kind": "session", "percent": 29, "resets_at": "2026-11-13T20:20:00.208789+00:00", "scope": null },
    { "kind": "weekly_all", "percent": 4, "resets_at": "2026-11-20T12:00:00.208812+00:00", "scope": null },
    {
      "kind": "weekly_scoped",
      "percent": 5,
      "resets_at": "2026-11-20T12:00:00.209075+00:00",
      "scope": { "model": { "id": null, "display_name": "Fable" }, "surface": null }
    }
  ]
} as const

export const OPENCODE_GO_USAGE = {
  "usage": {
    "rolling": {
      "status": "ok",
      "percent": 0,
      "resetsAt": "2026-11-13T21:15:50.000Z"
    },
    "weekly": {
      "status": "ok",
      "percent": 3,
      "resetsAt": "2026-11-16T00:00:00.000Z"
    },
    "monthly": {
      "status": "ok",
      "percent": 1,
      "resetsAt": "2026-12-12T02:22:24.000Z"
    }
  }
} as const

// `agy usage --json`, captured 2026-12-03 (the description text cut).
export const AGY_USAGE = {
  "conversation_id": "", "status": "SUCCESS", "response": "",
  "command": { "name": "usage", "data": { "groups": [{
    "name": "Gemini Models",
    "description": "Models within this group: Gemini 4 Hydrogen",
    "buckets": [
      { "id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.75, "reset_time": "2026-12-10T11:54:53Z" },
      { "id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0.02, "reset_time": "2026-12-03T16:54:53Z" }
    ]
  }] } }
} as const

// `agy usage --json` with two model groups, captured 2026-12-03 (descriptions and `response` cut).
export const AGY_USAGE_TWO_GROUPS = {
  "conversation_id": "", "status": "SUCCESS", "response": "",
  "command": { "name": "usage", "data": { "groups": [
    { "name": "Gemini Models", "buckets": [
      { "id": "gemini-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.9799666404724121, "reset_time": "2026-12-10T12:20:45Z" },
      { "id": "gemini-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0.9798666834831238, "reset_time": "2026-12-03T17:20:45Z" }
    ] },
    { "name": "Claude and GPT models", "buckets": [
      { "id": "3p-weekly", "name": "Weekly Limit Remaining", "window": "weekly", "remaining_fraction": 0.9960145950317383, "reset_time": "1970-01-01T00:00:00Z" },
      { "id": "3p-5h", "name": "Five Hour Limit Remaining", "window": "5h", "remaining_fraction": 0.9920290112495422, "reset_time": "1970-01-01T00:00:00Z" }
    ] }
  ] } }
} as const
