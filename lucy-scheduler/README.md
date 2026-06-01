# Lucy Scheduler

Lucy's sense of time. An OpenClaw tool plugin that lets the agent schedule
future messages to contacts (on any channel) and future tasks for herself,
backed by the gateway's cron store.

The design rule behind it: **the LLM decides _what_ and _who_; code owns the
_when_.** A small local model botches natural-language → cron conversion, so
the schedule parsing and dispatch live in TypeScript, not in the prompt. See
the top-level [README](../README.md#what-i-learned) for the why.

## Tools

- `remind` — schedule a message to a contact at a future time.
- `lucy_does_later` — schedule a task for Lucy herself to run later.
- `list_reminders` — list pending scheduled items.
- `delete_reminder` — cancel one.

Messages to the configured `principal` contact are tagged `[TO:USER]`;
everyone else gets `[TO:<NAME>]` — the same tag dialect `lucy-gmail` uses.

## Config

```jsonc
{
  "contacts": {
    "Mika": { "channel": "telegram", "address": "<chat-id>", "accountId": "Lucy" }
  },
  "principal": "Mika",
  "defaultTz": "Europe/Tallinn"
}
```

Talks to the OpenClaw gateway over its authenticated RPC (`cron.add` /
`cron.remove`); the gateway token is read from OpenClaw config at runtime, never
stored here.

## Build

```bash
npm install
npm run build
```

> ⚠️ Known issue: under concurrent fires the cron runner can throw
> `EmbeddedAttemptSessionTakeoverError` (session-file lock contention). Tracked
> in the top-level README's status section.
