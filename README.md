# Lucy 🌿 — a local-LLM personal secretary, built on OpenClaw

> **What this repo is.** My hands-on experiment with
> [**OpenClaw**](https://github.com/openclaw/openclaw) — an open-source,
> multi-channel AI-agent gateway — building a real, always-on personal
> assistant ("Lucy") that runs **entirely on a local LLM** (no cloud API).
>
> It's a **work-in-progress and a learning log, not a finished product** — see
> [Status & known issues](#status--known-issues). I'm publishing it because the
> interesting part isn't that it's done; it's what building it taught me about
> where a small local model can and can't be trusted, and how I engineered
> around those edges. The three OpenClaw plugins, the Android companion app, and
> the design notes below are mine; OpenClaw, Ollama, and the Gemma model are the
> off-the-shelf pieces I'm building *on top of*.

---

## The idea

Lucy is a secretary that lives on my own hardware. She triages forwarded mail,
schedules reminders, and keeps a light hand on my focus/screen-time — and she
does it through a ~4B-parameter model running locally on a single consumer GPU
(an RTX 3060 Ti, 8 GB). The north star is **inbox-zero-style calm**: the *volume*
of notifications she sends is treated as a failure metric, not an engagement one.

OpenClaw gives me the spine — channel adapters (Telegram), an agent loop, a tool
contract, a cron/gateway, a workspace + memory system. My job was to (a) wire a
local Ollama model into it and (b) build the plugins that turn a chat model into
something that can actually *do* the secretarial work.

## What I built (on top of OpenClaw)

| Component | What it is |
|---|---|
| [**`lucy-gmail`**](lucy-gmail) | OpenClaw tool plugin — **read-only** Gmail over IMAP (App Password). Skim / read / label-when-handled. **Never sends mail.** Email is an input pipe; Lucy's output goes to reminders, calendar, and Telegram, never back out as a reply. |
| [**`lucy-scheduler`**](lucy-scheduler) | OpenClaw tool plugin — schedule future messages to contacts and future tasks for Lucy, backed by the gateway cron store. The model picks *what/who*; **code owns the *when*** (NL→cron is exactly the kind of reasoning the small model fumbles). |
| [**`lucy-leash`**](lucy-leash) | OpenClaw startup plugin — a configurable **focus-guard / digital-wellbeing** subsystem. Watches AdGuard Home's query log, classifies blocks as real intent vs. background noise **using AdGuard's own metadata (zero hardcoded domain lists)**, and nudges over Telegram with burst-dedup + quiet hours. |
| [**`leash-watcher`**](leash-watcher) | A small **Android accessibility-service app** (Java, hand-built with `aapt2`/`d8`) that streams the *full* browser URL to the box, so the leash can match at page granularity instead of just domain. |
| [`adguard-mcp`](adguard-mcp) | **Third-party** (Solomon Neas) AdGuard Home MCP server, *vendored and trimmed* to read-only + `add_user_rule` (bypass tools removed). Kept here so the integration is reproducible — see [Credits](#credits). |

## Architecture

```
  Phone (Brave + leash-watcher) ──URLs──┐
                                         ▼
  Gmail ──IMAP(read-only)──►  ┌──────────────────────────┐
                              │   OpenClaw gateway         │
  AdGuard Home ──query log──► │   ├─ agent loop            │   ──Telegram──►  Me
                              │   ├─ lucy-gmail            │
                              │   ├─ lucy-scheduler (cron) │
                              │   ├─ lucy-leash            │
                              │   └─ adguard-mcp           │
                              └────────────┬───────────────┘
                                           ▼
                                 Ollama → gemma4:e4b (local, RTX 3060 Ti)
```

## What I learned

The single biggest lesson, and the design principle the whole project converged
on:

> **A small local model is good for *voice and judgment*, and bad at anything
> that must *reliably happen*. So: the LLM gets the narration and the
> classification calls; deterministic code owns all state and side-effects.**

Concretely, that meant:

- **Memory writes moved into code.** Asked to "remember X," the model would
  acknowledge it and then *not write the file* (3× in a row, then confabulate
  that it had). A deterministic inbound hook now intercepts `remember/memorize`
  and writes it. The model proposes; code persists.
- **Scheduling parse moved into code.** `lucy-scheduler` does the cron math in
  TypeScript; the model only supplies the intent.
- **Classification reads from the source of truth, not a prompt.** `lucy-leash`
  derives "what counts as intent" from AdGuard's own filter-list names and rule
  sections — so there's no stale hardcoded list to drift, and changing the
  AdGuard config changes the behavior with no code edit.
- **The prompt got *smaller*, not bigger.** The workspace files (SOUL / IDENTITY
  / USER / AGENTS) were cut from ~250 lines to ~80, facts-only, zero examples —
  because the small model leaks chain-of-thought and *copies examples verbatim*.
  Output is additionally sanitized in code to strip leaked reasoning / `[[tts]]`
  directives before anything reaches a human.
- **The toolset got trimmed.** ~26 built-in tools down to 16 via `tools.deny`,
  cutting context bloat and removing capabilities a secretary shouldn't have.

## Stack

- **Agent framework:** [OpenClaw](https://github.com/openclaw/openclaw)
- **Inference:** [Ollama](https://ollama.com) serving `gemma4:e4b` on an RTX
  3060 Ti (8 GB), 120k context, q8 KV cache
- **Plugins:** TypeScript (compiled with the OpenClaw plugin toolchain; tests
  via the bundled runner)
- **Companion app:** Java / Android accessibility service
- **Channels:** Telegram; **network policy:** AdGuard Home

## Status & known issues

Lucy is **not fully working** right now — this is a live experiment. Honest state:

- ✅ Telegram bot wired end-to-end; first-class DM replies through the local model.
- ✅ `lucy-leash` classifier + anti-spam + Android URL stream validated end-to-end.
- ✅ Read-only Gmail plumbing and the scheduler tool contract are in place.
- ✅ `lucy-leash` has a passing unit-test suite (classifier / URL-lock / output sanitizer).
- 🟡 **Cron reminders: mitigated, hardware-bound** (was the most visible "not
  working" symptom). Intermittent `EmbeddedAttemptSessionTakeoverError`: the
  embedded runner releases the session lock during generation, and a slow
  **cold model load under memory pressure** (gemma4:e4b doesn't stay resident on
  this 8 GB-GPU / 15 GB-RAM box) blows that window open. A context-injection
  helper made it worse by bloating the prompt. Mitigated by retiring that helper
  + a lean isolated reminders agent (shorter/faster turns); the residual is a
  genuine memory constraint. Full debugging write-up:
  [`docs/reminders-isolation.md`](docs/reminders-isolation.md).
- ⚠️ The per-URL **unblock state machine** in `lucy-leash` is still a TODO; the
  watcher streams URLs but the request-unblock flow isn't wired.
- ⚠️ `leash-watcher` ships with `android:debuggable="true"` for development —
  must be flipped to `false` before any real use.

## Repo layout

```
lucy-gmail/        OpenClaw plugin — read-only Gmail (TS)
lucy-scheduler/    OpenClaw plugin — reminders / scheduled tasks (TS)
lucy-leash/        OpenClaw plugin — focus-guard over AdGuard (TS, tested)
leash-watcher/     Android accessibility app — URL streamer (Java)
adguard-mcp/       vendored third-party AdGuard MCP server (see Credits)
scripts/           operational helpers (e.g. the retired cron-context injector)
docs/              deep-dives — e.g. the cron session-takeover root cause + fix
*.stock-default.md OpenClaw's stock SOUL/AGENTS templates, kept to show what I
                   started from before trimming them for the small model
```

Each plugin builds independently (`npm install && npm run build`); secrets are
supplied through OpenClaw's own config/credential store and are **not** in this
repo (the live config and its backups are git-ignored).

## Credits

- [**OpenClaw**](https://github.com/openclaw/openclaw) — the agent gateway this
  is all built on.
- [**Ollama**](https://ollama.com) + Google's **Gemma** — local inference.
- **`adguard-mcp/`** — third-party AdGuard Home MCP plugin originally by
  **Solomon Neas**, vendored here in trimmed form under its own MIT license
  (`adguard-mcp/LICENSE`).

## License

MIT — see [LICENSE](LICENSE). (The vendored `adguard-mcp/` is governed by its
own license.)
