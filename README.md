# @four-bytes/four-opencode-notification

> Multi-provider webhook notifications for opencode **and Claude Code** — Discord, Slack, MS Teams, and generic webhooks with TUI toast.

[![npm](https://img.shields.io/npm/v/@four-bytes/four-opencode-notification)](https://www.npmjs.com/package/@four-bytes/four-opencode-notification)
[![license](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)
[![bun](https://img.shields.io/badge/runtime-bun-orange)](https://bun.sh)

## Why?

Get notified when opencode or Claude Code needs a permission, waits for you, fails, or finishes a long turn — with the same rules in both. Supports 4 webhook providers with configurable routing. Manual `notify_send` tool lets agents send custom notifications. TUI toast shows when webhooks fire.

## Quickstart

```bash
opencode plugin @four-bytes/four-opencode-notification -g
```

Restart opencode.

## Configuration

Two files are read and merged; the project file wins:

1. **Global** `~/.config/four-notify/notify.json` (path override: `FOUR_NOTIFY_CONFIG`) — the place for webhook URLs, so they never sit in a project folder.
2. **Project** `.opencode/notify.json` — targets are merged by `id`, `routes` and `defaults` per key.

Example:

```json
{
  "targets": [
    {
      "id": "teams-dev",
      "provider": "msteams",
      "url": "https://prod-XX.logic.azure.com/workflows/...",
      "format": "flat",
      "enabled": true
    }
  ],
  "defaults": { "format": "flat" },
  "routes": {
    "session.idle": ["teams-dev"],
    "session.error": ["teams-dev"]
  },
  "tools": {
    "notify_send": { "defaultTargets": ["teams-dev"] }
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `targets[].id` | string | — | Target identifier |
| `targets[].provider` | string | — | `discord`, `slack`, `msteams`, `generic` |
| `targets[].url` | string | — | Webhook URL, or `{env:NAME}` / `{file:~/.secrets/teams-webhook}` to keep the secret out of the config |
| `targets[].env` | string | — | Name of an env var holding the URL (checked before `url`) |
| `targets[].mention` | string | — | Discord only: prepended to warn/error messages, e.g. `<@123456789>` so the phone rings |
| `targets[].throttleSeconds` | number | `defaults.throttleSeconds` | Window per target **and event**; `permission.asked` and `session.error` are never throttled |
| `targets[].format` | string | `"flat"` | MS Teams: `"flat"` or `"adaptive"` |
| `targets[].enabled` | boolean | `true` | Enable/disable target |
| `routes` | object | — | Event → target ID mapping |
| `defaults.format` | string | `"flat"` | Default MS Teams card format |
| `defaults.throttleSeconds` | number | `120` | Default throttle window |
| `defaults.minTurnSeconds` | number | `120` | Claude Code: a finished turn notifies only if it ran at least this long |
| `defaults.excerptChars` | number | `300` | Claude Code: characters of the final answer in a "finished" message |

MS Teams: use a Teams **Workflows** webhook ("Post to a channel when a webhook request is received") with `"format": "adaptive"`. Webhook calls time out after 4 s.

## Tools

| Tool | Description |
|------|-------------|
| `notify_send` | Send notification to configured targets |

### `notify_send`

| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `title` | string | — | Notification title |
| `body` | string | — | Notification body (markdown) |
| `targets` | string[] | config default | Target IDs to send to |
| `level` | string | `"info"` | `info`, `warn`, `error` |
| `summary` | boolean | `false` | Mark as final summary |

## Events — the same behaviour in opencode and Claude Code

One shared core (`src/core.ts`) decides what is worth a message; `src/hooks.ts` (opencode) and `src/claude-hook.ts` (Claude Code) only translate their native events.

| Route | opencode trigger | Claude Code trigger | Rule |
|---|---|---|---|
| `permission.asked` | `permission.ask` | `Notification` `permission_prompt` | always, never throttled |
| `input.waiting` (legacy alias `question.asked`) | `question` tool (when it starts) | `Notification` `idle_prompt`, `elicitation_dialog`, `agent_needs_input` | throttled |
| `session.idle` | `chat.message` starts the turn, `session.idle` ends it | `UserPromptSubmit` starts, `Stop` ends | only if the turn ran ≥ `defaults.minTurnSeconds`; carries an excerpt of the final answer and the duration |
| `session.error` | `session.error` | `StopFailure` | always, never throttled |
| `work.finished` | `notify_send(summary: true)` | — | manual |

Subagents are ignored in both worlds (opencode child sessions with `parentID`, Claude events with `agent_id`). Remove a route to disable it — manual `notify_send` still works.

**Behaviour change in 0.4.0:** `session.idle` no longer fires after every turn, only after turns of at least `minTurnSeconds` (default 120; set `0` for the old behaviour). Throttle windows are per target **and** event.

## herdr sidebar progress

When opencode runs inside herdr (`HERDR_ENV=1`, `HERDR_PANE_ID` and `HERDR_SOCKET_PATH` set), the plugin shows the latest todo progress in the agent sidebar through the herdr socket method `pane.report_metadata` with source `herdr-progress`.

- Each `todowrite` call in the root session or a child session updates the sidebar to `oc · <done>/<total> <in-progress todo>` (step truncated to 40 characters, omitted when nothing is in progress) with `progress=<done>/<total>` and `step=<in-progress todo>` tokens. The most recent todo list wins.
- An empty todo list clears the display agent and both tokens.
- When a root session goes idle with every todo completed, the display agent and both tokens are cleared. Child session idle events and incomplete lists do not clear it.
- Outside herdr nothing is sent and no socket connection is attempted. Socket errors, timeouts (500 ms) and missing sockets are ignored without delaying tool calls.

**New in 0.5.0:** herdr sidebar todo progress.

## Trust model

The global config belongs to you; a project `.opencode/notify.json` arrives with a cloned repo and is not trusted:

- For a target the global config defines, a project may change `enabled`, `throttleSeconds` and `format`, never `url`, `env`, `mention` or `provider`.
- New targets from a project are **ignored** while a global config exists, unless it sets `"allowProjectTargets": true`. Accepted ones keep only a literal `url` (no `env`, no placeholder).
- `{env:}` / `{file:}` placeholders are resolved only in the global config.
- `routes`, `defaults` and `tools.notify_send` from a project apply — they can only point at targets that passed the rules above.
- Without a global config, the opencode plugin uses the project config as is (the pre-0.4 opencode setup). The Claude Code hook does not: without a global config it ignores the project file and sends nothing (#33).
- Webhook URLs are redacted from every error a tool or hook returns.

## Claude Code

`dist/claude-hook.js` is the Claude Code adapter: it reads the hook event from stdin, always exits 0 and prints nothing. State (turn starts, throttle windows) lives in `$CLAUDE_PLUGIN_DATA`, else `~/.cache/four-notify/`.

Register it in `~/.claude/settings.json` (a packaged Claude plugin `four-notify` is planned). `UserPromptSubmit` runs synchronously because it only writes a timestamp; the others run `async` so a slow webhook never delays Claude:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "bun /path/to/four-opencode-notification/dist/claude-hook.js" }] }],
    "Notification": [{ "hooks": [{ "type": "command", "command": "bun /path/to/four-opencode-notification/dist/claude-hook.js", "async": true }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "bun /path/to/four-opencode-notification/dist/claude-hook.js", "async": true }] }],
    "StopFailure": [{ "hooks": [{ "type": "command", "command": "bun /path/to/four-opencode-notification/dist/claude-hook.js", "async": true }] }]
  }
}
```

Minimal global config for Teams + Discord:

```json
{
  "defaults": { "minTurnSeconds": 120 },
  "targets": [
    { "id": "teams", "provider": "msteams", "format": "adaptive", "url": "{file:~/.secrets/teams-webhook}" },
    { "id": "discord", "provider": "discord", "url": "{file:~/.secrets/discord-webhook}", "mention": "<@YOUR_USER_ID>" }
  ],
  "routes": {
    "permission.asked": ["teams", "discord"],
    "input.waiting": ["discord"],
    "session.idle": ["teams", "discord"],
    "session.error": ["discord"]
  }
}
```

## Contributing

PRs welcome! See [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
bun install
bun run build
bun test
```

**Requirements:** Bun >= 1.0, opencode with plugin support.

## License

Apache-2.0 — see [LICENSE](LICENSE)

---

> If this plugin saves you tokens or time, consider leaving a ⭐ on [GitHub](https://github.com/four-bytes/four-opencode-notification).
