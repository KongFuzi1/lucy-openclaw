# Lucy Leash

A **focus-guard / digital-wellbeing** subsystem for Lucy. It watches what's
actually getting blocked on the network, decides whether a block reflects real
*intent* (you went looking for something you'd asked to be kept away from) or
just background noise, and — only for real intent — has Lucy send a gentle,
non-judgmental nudge over Telegram.

The interesting part is that **nothing about the policy is hardcoded.** The
classifier reads AdGuard Home's *own* metadata — subscribed filter-list names
and the `! section` headers in your user rules — to decide what counts. Change
your AdGuard setup and the leash follows, no code edit. See
[`src/index.ts`](src/index.ts) (`classifyBlock` / `fetchMeta`).

## How it works

1. Polls the AdGuard Home query log (`pollIntervalMs`).
2. `classifyBlock` labels each block as `content` (real intent),
   `service` (a Blocked-Service hit, burst-gated so lone background lookups
   stay quiet), or `silent` (ads/trackers/DoH — never narrated).
3. Burst dedup + a global cooldown + configurable quiet hours keep it from
   ever spamming. Volume of pings is treated as failure, not success.
4. A companion Android accessibility app
   ([`../leash-watcher`](../leash-watcher)) streams the *full* browser URL to
   the box so a block can be matched at page granularity, not just domain
   (`urllock.ts`).

## Config

See [`openclaw.plugin.json`](openclaw.plugin.json) for the full schema. Key
knobs:

| key | meaning |
|---|---|
| `adguardUrl` / `adguardUser` / `adguardPassword` | AdGuard Home admin API |
| `contentListNamePattern` | regex over filter-list **names** that mean "intent" |
| `noiseSectionPattern` | regex over `! section` headers that mean "ignore" |
| `burstWindowMs` / `globalCooldownMs` | anti-spam gates |
| `quietStartHour` / `quietEndHour` / `quietTz` | no nudges overnight |
| `telegramChatId` | where nudges land |

## Build

```bash
npm install
npm run plugin:build
npm run plugin:validate
npm test
```

The test suite (`src/*.test.ts`) covers the classifier, the URL-lock matcher,
and the Telegram output sanitizer (which strips chain-of-thought / `[[tts]]`
leaks from the small model's raw output).
