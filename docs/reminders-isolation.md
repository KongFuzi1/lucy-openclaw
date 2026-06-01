# Debugging Lucy's cron reminder takeovers

A write-up of a real, intermittent failure in Lucy's scheduled reminders — and
the debugging arc, including an initial fix that turned out to be incomplete.
It's a good illustration of the project's core thesis: **a small local model is
fine for voice and judgment, but anything that must reliably happen has to be
engineered around the model — and on constrained hardware, the constraint is
usually memory.**

## Symptom

Lucy's daily reminders (OpenClaw cron `agentTurn` jobs) failed *intermittently*
with:

```
EmbeddedAttemptSessionTakeoverError: session file changed while embedded
prompt lock was released: .../sessions/<uuid>.jsonl
```

Per-day history for one job showed it clearly:

```
05-25 ok  05-26 ok  05-27 ok  05-28 ok
05-29 TAKEOVER  05-30 TAKEOVER  05-31 TAKEOVER  06-01 ok
```

Intermittent, not a clean regression — which is the tell for a *race* gated by
something environmental.

## How the takeover works

OpenClaw runs a cron `agentTurn` as an *embedded* turn. To let other work
proceed during generation, the embedded runner takes a write-lock on the
session `.jsonl`, records a "fence" fingerprint (`dev/ino/size/mtime/ctime`),
**releases the lock right before calling the model**, and re-checks the
fingerprint when the model returns. If the file changed — or re-acquiring the
lock times out because generation ran too long — it assumes the session was
"taken over" and aborts. The wider that lock-released window, the likelier the
abort.

Ruled out along the way (verified against OpenClaw v2026.5.19): it's not
`wakeMode` (the isolated path never heartbeats), not cross-job concurrency
(`maxConcurrentRuns` defaults to 1), not `cron.retry` (one-shot + transient
errors only), and not the Google prompt cache (doesn't apply to Ollama).

## The real driver: memory, not contention

The first fix was to move reminders to a **dedicated, isolated agent** so the
busy `main` runtime couldn't write their session. That helped *short* turns —
but a realistic `[LINK-REWRITE]` reminder still took over on the isolated agent,
which has no other writer. So contention wasn't the root cause.

The root cause was **memory**:

- `gemma4:e4b` needs ~6.7 GB, but the box has an 8 GB GPU (~5.8 GB free) and
  15 GB RAM — and the model's context is pinned at **120k tokens**, whose KV
  cache is what inflates it past the GPU into RAM/swap.
- With reminders firing hours apart and Ollama's default 5-minute keep-alive,
  **the model isn't resident at fire time** — every fire cold-loads ~6.7 GB
  under memory pressure. A slow (or failing) cold load blows the lock-released
  window wide open → takeover. The `ok`/`TAKEOVER` days line up with how loaded
  the box was.

A context-injection helper made it worse: it prepended each reminder's recent
run-summaries as a `[RECENT FIRES]` block, **bloating the prompt** (longer
generation → wider window) and feeding a 4B model its own past outputs as
examples to copy (it copies examples — so bad replies seeded worse ones).

## What was actually changed

- **Retired the `[RECENT FIRES]` injector** (timer disabled, payloads reset to
  short clean templates) — back to the short-turn regime that worked.
  ([`scripts/lucy-refresh-cron-context.py`](../scripts/lucy-refresh-cron-context.py))
- **Dedicated, lean isolated `reminders` agent** — minimal prompt → faster
  turn → narrower window, and no contention from `main`'s heartbeat/Telegram/
  leash poller.

These narrow the window enough that reminders succeed *when the box has memory
headroom*. The residual failure mode is a **hardware constraint**: on-demand E4B
isn't reliably resident on this box. The honest options to fully close it are
to keep the model warm (`OLLAMA_KEEP_ALIVE`, at a steady ~6.7 GB cost), shrink
the context so it fits the GPU, or deliver fixed-text reminders deterministically
(no model at all).

## Takeaways

- Intermittent + environment-correlated = look for a *resource* race, not just
  a logic bug.
- A slow local model is the multiplier: it turns a latent lock window into a
  frequent abort. On constrained hardware, **surface the VRAM/RAM math before
  reaching for config workarounds.**
- An initial fix that passes a trivial test can mask the real cause — the
  realistic workload is the test that matters.
