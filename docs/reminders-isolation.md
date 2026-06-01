# Cron reminders: the session-takeover bug, and isolating reminder turns

A write-up of a real concurrency bug in Lucy's scheduled reminders, why it
happened, and how it was fixed. It's a good illustration of the project's
core thesis: **a small local model is fine for voice and judgment, but anything
that must reliably happen has to be engineered around the model, not through
it.**

## Symptom

Lucy's daily reminders (built on OpenClaw cron `agentTurn` jobs) failed
*intermittently* — roughly two fires in three — with:

```
EmbeddedAttemptSessionTakeoverError: session file changed while embedded
prompt lock was released: .../agents/main/sessions/<uuid>.jsonl
```

The successful fires often produced garbage too ("No action required.", leaked
chain-of-thought), which turned out to be a separate issue (see
[The `[RECENT FIRES]` lesson](#the-recent-fires-lesson)).

## Root cause

OpenClaw runs a cron `agentTurn` as an *embedded* turn inside the gateway
process. To let other work proceed while the model generates, the embedded
runner:

1. takes a write-lock on the session `.jsonl`,
2. records a "fence" fingerprint of the file (`dev/ino/size/mtimeNs/ctimeNs`)
   and **releases the lock right before calling the model**,
3. re-acquires the lock when the model returns and **re-checks the fingerprint**.
   If the file changed while the lock was released, it assumes another writer
   "took over" the session and aborts rather than corrupt it.

The reminders ran as agent `main`. `main` is the *busy* agent — it also handles
Telegram, the heartbeat, and the always-on `lucy-leash` AdGuard poller. And the
model is `gemma4:e4b` on a single consumer GPU, so the generation window is
**tens of seconds long**. That's a wide-open window for some other piece of
`main`'s runtime to write to the session file → fence breaks → takeover abort.
When the window happened to be quiet, the fire succeeded. Hence the
intermittency.

Things that were ruled out along the way (all verified against the OpenClaw
source, v2026.5.19):

- **Not `wakeMode`.** The `isolated`/detached cron path never fires a heartbeat;
  the `wakeMode: "now"` heartbeat only applies to `sessionTarget: "main"` jobs.
- **Not cross-job concurrency.** `cron.maxConcurrentRuns` defaults to 1.
- **Not retryable.** `cron.retry` covers *one-shot* jobs and only recognized
  transient errors (`rate_limit`/`overloaded`/`network`/`timeout`/`server_error`).
  A session takeover is none of those.

## The fix: a dedicated, quiet agent

`sessionTarget: "isolated"` already gave each run its own session *file*, but
those files still lived under the **busy `main` agent**, sharing its runtime.

The fix was to move reminder turns to a **dedicated `reminders` agent** with:

- its own isolated state dir (`agents/reminders/`), so `main`'s heartbeat /
  Telegram / leash activity can't write to its sessions;
- **no channel bindings** (no inbound traffic → the agent's sessions are quiet,
  written only by the reminder turn itself);
- a lean, Lucy-voiced workspace (the small model leaks less with a minimal
  prompt — see the thesis);
- the same `gemma4:e4b` model. Delivery to Telegram still happens via each cron
  job's own `delivery` block, independent of the agent.

With no concurrent writer to the reminders agent's session, the fence can't
break — regardless of how slow the model is.

Verification: a no-delivery test job fired repeatedly on the `reminders` agent
with **zero** `EmbeddedAttemptSessionTakeoverError` (vs. the ~2/3 failure rate on
`main`).

> Note: OpenClaw resolves an unknown `agentId` back to the default agent, so the
> dedicated agent has to be a real declared agent (`openclaw agents add`), not
> just a string on the job.

## The `[RECENT FIRES]` lesson

The garbage replies had a separate cause. A helper
([`scripts/lucy-refresh-cron-context.py`](../scripts/lucy-refresh-cron-context.py))
injected each reminder's last few *run summaries* into its payload as a
`[RECENT FIRES — do not repeat this phrasing]` block, to stop Lucy repeating
herself day to day.

On a 4B model this backfired twice over: it **bloated the prompt** (longer
generation → wider takeover window) and, worse, it fed the model **its own past
(bad) outputs as examples** — and a small model copies examples. So one bad
reply seeded the next.

This is the project thesis again: the anti-repetition idea was sound for a big
model and counterproductive for a small one. The injector is **retired** (the
reminders are short `[LINK-REWRITE]` prompts that the lean agent already varies
naturally), kept in `scripts/` as a record of the experiment.

## Takeaways

- A slow local model turns *any* shared-state race into a frequent one — the
  long generation window is the multiplier.
- "Isolated session file" ≠ "isolated runtime." Isolation has to extend to who
  *else* can write that file.
- For a small model, less context is more: trimming the prompt fixed both
  latency and output quality.
