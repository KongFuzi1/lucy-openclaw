import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { appendFileSync } from "node:fs";

/**
 * Deterministic memory capture. The E4B model can't be trusted to write memory
 * on "remember X" (it acknowledges conversationally, makes no tool call, then
 * confabulates success). So we intercept the inbound message in code and write
 * it ourselves — Lucy's reply becomes true regardless of what she says.
 */
const MEMORY_PATH = `${process.env.HOME}/.openclaw/workspace/MEMORY.md`;
const REMEMBER_RE = /\b(?:remember|memori[sz]e)\b/i;

/** Pull the thing-to-remember out of a "remember/memorize ..." message. */
export function extractNote(content: string): string | null {
  const m = content.match(
    /\b(?:remember|memori[sz]e)\b\s*(?:that\b|this\b|to\b|:)?\s*(.+)/is,
  );
  let note = (m?.[1] ?? "").trim();
  note = note.replace(/\s*(?:please|thanks|thank you|thx)\.?\s*$/i, "").trim();
  // collapse whitespace/newlines so it's one tidy line
  note = note.replace(/\s+/g, " ").trim();
  return note || null;
}

/**
 * Lucy Leash
 *
 * Watches AdGuard Home's blocked-DNS queries via its HTTP API. When Mika hits
 * a blocked domain, we ask Lucy (via runEmbeddedPiAgent — she loads her
 * SOUL/IDENTITY/USER files so the voice stays hers) to write one short
 * Telegram nag, then deliver it through the Telegram channel adapter.
 *
 * Burst-dedupes (same domain inside a window = one event), honors quiet hours,
 * and is intentionally minimal so we can extend with YouTube time-walls and
 * unblock-request handling later. Config schema lives in openclaw.plugin.json.
 */

type Config = {
  adguardUrl: string;
  adguardUser: string;
  adguardPassword: string;
  pollIntervalMs: number;
  burstWindowMs: number;
  globalCooldownMs: number;
  telegramAccountId: string;
  telegramChatId: string;
  quietStartHour: number;
  quietEndHour: number;
  quietTz: string;
  serviceBurstThreshold: number;
  serviceBurstWindowMs: number;
  // Regex sources (case-insensitive). We classify blocks from AdGuard's OWN
  // metadata rather than a hardcoded domain list — see classifyBlock / fetchMeta.
  contentListNamePattern: string; // filter-list NAMES that mean "intent" (e.g. a flagged category)
  noiseSectionPattern: string;    // user-rule "! comment" headers that mean "noise" (e.g. DoH)
  metaRefreshMs: number;          // how often to re-read AdGuard filter metadata
}

/**
 * Per-query rule match from AdGuard's query log. `filter_list_id` tells us which
 * list caught it: a user-rules block is `0`, a Blocked-Services hit is `-2`, and
 * subscribed lists carry their configured id. `text` is the matching rule, e.g.
 * "||mangadex.org^", which matches verbatim against the user_rules entries.
 */
interface AdGuardRuleMatch {
  filter_list_id?: number;
  text?: string;
}

interface AdGuardQuery {
  time: string;
  reason: string;
  question?: { name?: string; type?: string };
  rules?: AdGuardRuleMatch[];
  service_name?: string; // AdGuard labels Blocked-Service hits, e.g. "youtube"
  client?: string;
}

/**
 * Classification metadata derived live from AdGuard (no hardcoded domain lists):
 *  - contentListIds: ids of subscribed filter lists whose NAME looks like
 *    intent content (default: configured categories). A block from one = "content".
 *  - userRuleClass: each custom user rule mapped to "content" or "silent" by the
 *    "! section" comment it sits under (DoH/bypass sections = silent, the rest =
 *    content). Keyed by the exact rule text so query-log rows match verbatim.
 */
interface AdGuardMeta {
  contentListIds: Set<number>;
  userRuleClass: Map<string, "content" | "silent">;
}

export default definePluginEntry({
  id: "lucy-leash",
  name: "Lucy Leash",
  description:
    "Watch AdGuard DNS blocks and route Lucy to nag Mika via Telegram. Honors burst dedup + quiet hours.",
  register(api: any) {
    // Deterministic "remember X" capture — fires on every inbound message,
    // writes to MEMORY.md in code so it can't be dropped or confabulated.
    try {
      api.registerHook?.("message", async (event: any) => {
        try {
          if (event?.type !== "message" || event?.action !== "received") return;
          const content: string = event?.context?.content ?? "";
          if (!content || /\?\s*$/.test(content.trim())) return; // skip questions
          if (!REMEMBER_RE.test(content)) return;
          const note = extractNote(content);
          if (!note) return;
          const date = new Date().toISOString().slice(0, 10);
          appendFileSync(MEMORY_PATH, `\n- ${date} — ${note}`, "utf8");
          api.logger?.info?.(`lucy-leash: remembered "${note}"`);
        } catch (err: any) {
          api.logger?.warn?.(`lucy-leash: remember hook failed: ${err?.message ?? err}`);
        }
      }, { name: "lucy-remember-capture", description: "Deterministic 'remember X' -> MEMORY.md" });
      api.logger?.info?.("lucy-leash: remember hook registered");
    } catch (err: any) {
      api.logger?.warn?.(`lucy-leash: could not register remember hook: ${err?.message ?? err}`);
    }

    let pollTimer: NodeJS.Timeout | null = null;
    let metaTimer: NodeJS.Timeout | null = null;
    let lastSeenMs = Date.now();
    const lastBlockByDomain = new Map<string, number>();
    let lastNagAtMs = 0;
    // AdGuard-derived classification metadata, refreshed periodically.
    let meta: AdGuardMeta | null = null;
    // Recent blocked-service lookups per service (e.g. "youtube"), for burst
    // detection: one stray background hit is silent; a real cluster = intent.
    const serviceHits = new Map<string, { d: string; t: number }[]>();

    api.registerService({
      id: "lucy-leash-watcher",
      start: async () => {
        const cfg = readPluginConfig(api);
        if (!cfg) return;

        const auth =
          "Basic " +
          Buffer.from(`${cfg.adguardUser}:${cfg.adguardPassword}`).toString("base64");

        // Load filter metadata up front, then refresh on an interval so newly
        // added blocklists / user-rule sections are picked up without a restart.
        meta = await fetchMeta(api, cfg, auth);
        metaTimer = setInterval(() => {
          fetchMeta(api, cfg, auth)
            .then((m) => {
              if (m) meta = m;
            })
            .catch(() => {});
        }, cfg.metaRefreshMs);
        metaTimer.unref?.();

        const tick = async () => {
          try {
            const res = await fetch(
              `${cfg.adguardUrl}/control/querylog?response_status=blocked&limit=100`,
              { headers: { Authorization: auth } },
            );
            if (!res.ok) {
              api.logger?.warn?.(
                `lucy-leash: AdGuard responded ${res.status} ${res.statusText}`,
              );
              return;
            }
            const body = (await res.json()) as { data?: AdGuardQuery[] };
            const fresh = (body.data ?? [])
              .filter((q) => q?.time && Date.parse(q.time) > lastSeenMs)
              .reverse();

            for (const q of fresh) {
              const ts = Date.parse(q.time);
              lastSeenMs = Math.max(lastSeenMs, ts);
              const domain = q.question?.name?.toLowerCase().replace(/\.$/, "");
              if (!domain) continue;

              // Only genuine intent reaches Lucy. Background ad/tracker/DoH junk
              // is blocked silently — narrating it is the "scoreboard for your
              // phone's background traffic" failure. Classification comes from
              // AdGuard's own metadata (which list/section caught it), not a
              // hardcoded domain list.
              const cls = classifyBlock(q, meta, cfg);
              if (cls === "silent") {
                api.logger?.debug?.(
                  `lucy-leash: silent block (not intent): ${domain} [${q.reason}]`,
                );
                continue;
              }

              // A service block (e.g. YouTube out-of-window) on a single domain
              // is almost always background — apps, link previews and the app's
              // own sync resolve the service constantly. Require a burst of
              // *distinct* domains in the service (AdGuard labels them with the
              // same service_name) before it counts as him actually opening it.
              let dedupKey = domain;
              let firedService: string | null = null;
              if (cls === "service") {
                const svc = q.service_name?.toLowerCase() || domain;
                dedupKey = `svc:${svc}`;
                const hits = (serviceHits.get(svc) ?? []).filter(
                  (h) => ts - h.t < cfg.serviceBurstWindowMs,
                );
                hits.push({ d: domain, t: ts });
                serviceHits.set(svc, hits);
                const distinct = new Set(hits.map((h) => h.d)).size;
                if (distinct < cfg.serviceBurstThreshold) {
                  api.logger?.debug?.(
                    `lucy-leash: service ${svc} (${domain}) below burst (${distinct}/${cfg.serviceBurstThreshold}) — silent`,
                  );
                  continue;
                }
                firedService = svc;
              }

              const last = lastBlockByDomain.get(dedupKey);
              if (last && ts - last < cfg.burstWindowMs) continue;
              lastBlockByDomain.set(dedupKey, ts);

              if (Date.now() - lastNagAtMs < cfg.globalCooldownMs) continue;

              if (inQuietHours(cfg)) {
                api.logger?.debug?.("lucy-leash: quiet hours, skipping");
                continue;
              }

              lastNagAtMs = Date.now();
              if (firedService) serviceHits.delete(firedService);
              await dispatchNag(api, cfg, {
                domain,
                kind: cls,
                serviceName: q.service_name,
              });
            }
          } catch (err: any) {
            api.logger?.warn?.(`lucy-leash: poll failed: ${err?.message ?? err}`);
          }
        };

        await tick().catch(() => {});
        pollTimer = setInterval(() => {
          tick().catch(() => {});
        }, cfg.pollIntervalMs);
        pollTimer.unref?.();
        api.logger?.info?.(
          `lucy-leash: watcher started (poll=${cfg.pollIntervalMs}ms burst=${cfg.burstWindowMs}ms cooldown=${cfg.globalCooldownMs}ms)`,
        );
      },
      stop: async () => {
        if (pollTimer) clearInterval(pollTimer);
        if (metaTimer) clearInterval(metaTimer);
        pollTimer = null;
        metaTimer = null;
        api.logger?.info?.("lucy-leash: watcher stopped");
      },
    });
  },
});

function readPluginConfig(api: any): Config | null {
  const entry = api?.config?.plugins?.entries?.["lucy-leash"];
  const raw = entry?.config ?? entry;
  if (!raw || typeof raw !== "object") {
    api.logger?.warn?.(
      "lucy-leash: no plugin config in openclaw.json (plugins.entries['lucy-leash'].config)",
    );
    return null;
  }
  if (!raw.adguardPassword) {
    api.logger?.warn?.("lucy-leash: adguardPassword missing — idle");
    return null;
  }
  if (!raw.telegramChatId) {
    api.logger?.warn?.("lucy-leash: telegramChatId missing — idle");
    return null;
  }
  return {
    adguardUrl: raw.adguardUrl ?? "http://localhost",
    adguardUser: raw.adguardUser ?? "admin",
    adguardPassword: raw.adguardPassword,
    pollIntervalMs: raw.pollIntervalMs ?? 10_000,
    burstWindowMs: raw.burstWindowMs ?? 10 * 60_000,
    globalCooldownMs: raw.globalCooldownMs ?? 2 * 60_000,
    telegramAccountId: raw.telegramAccountId ?? "Lucy",
    telegramChatId: String(raw.telegramChatId),
    quietStartHour: raw.quietStartHour ?? 22,
    quietEndHour: raw.quietEndHour ?? 8,
    quietTz: raw.quietTz ?? "Europe/Kyiv",
    serviceBurstThreshold: raw.serviceBurstThreshold ?? 4,
    serviceBurstWindowMs: raw.serviceBurstWindowMs ?? 60_000,
    contentListNamePattern:
      raw.contentListNamePattern ?? "category-a|category-b",
    noiseSectionPattern:
      raw.noiseSectionPattern ?? "doh|dns|bypass|telemetry|\\bads?\\b|track",
    metaRefreshMs: raw.metaRefreshMs ?? 10 * 60_000,
  };
}

/**
 * Parse AdGuard's flat user_rules into a per-rule classification, using the
 * "! comment" section headers Mika already writes (e.g. "! manga",
 * "! reddit (web + app)", "! block DoH endpoints"). Rules under a section whose
 * header matches the noise pattern (DoH/bypass/etc) are "silent"; everything
 * else is "content". Keyed by the exact rule text so query-log rows match.
 */
export function parseUserRules(
  rules: string[],
  noiseSectionRe: RegExp,
): Map<string, "content" | "silent"> {
  const out = new Map<string, "content" | "silent">();
  let sectionIsNoise = false;
  for (const raw of rules) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("!") || line.startsWith("#")) {
      sectionIsNoise = noiseSectionRe.test(line);
      continue;
    }
    out.set(line, sectionIsNoise ? "silent" : "content");
  }
  return out;
}

/**
 * Read classification metadata straight from AdGuard so we never hardcode which
 * domains are "content". Returns null on failure (caller keeps the last good
 * copy). Reads /control/filtering/status: subscribed lists whose NAME matches
 * the content pattern, plus the parsed user_rules.
 */
export async function fetchMeta(
  api: any,
  cfg: Config,
  auth: string,
): Promise<AdGuardMeta | null> {
  try {
    const res = await fetch(`${cfg.adguardUrl}/control/filtering/status`, {
      headers: { Authorization: auth },
    });
    if (!res.ok) {
      api.logger?.warn?.(
        `lucy-leash: filtering/status ${res.status} ${res.statusText}`,
      );
      return null;
    }
    const body = (await res.json()) as {
      filters?: { id?: number; name?: string; enabled?: boolean }[];
      user_rules?: string[];
    };
    const nameRe = new RegExp(cfg.contentListNamePattern, "i");
    const contentListIds = new Set<number>();
    for (const f of body.filters ?? []) {
      if (typeof f.id === "number" && f.name && nameRe.test(f.name)) {
        contentListIds.add(f.id);
      }
    }
    const userRuleClass = parseUserRules(
      body.user_rules ?? [],
      new RegExp(cfg.noiseSectionPattern, "i"),
    );
    api.logger?.info?.(
      `lucy-leash: meta refreshed (contentLists=${[...contentListIds].join(",") || "none"}, userRules=${userRuleClass.size})`,
    );
    return { contentListIds, userRuleClass };
  } catch (err: any) {
    api.logger?.warn?.(`lucy-leash: meta fetch failed: ${err?.message ?? err}`);
    return null;
  }
}

/**
 * Classify a blocked query using AdGuard's own metadata — no hardcoded domains:
 *  - "service": a Blocked-Services hit (e.g. YouTube out-of-window). Caller
 *    burst-gates it since single hits are usually background.
 *  - "content": caught by a content-named filter list OR by a user rule
 *    in a non-noise section (manga / reddit). A single hit = real intent.
 *  - "silent": everything else (general ad/tracker lists, DoH-section rules).
 *
 * If metadata isn't loaded yet, only services classify; blacklist hits stay
 * silent rather than risk a false nag.
 */
export function classifyBlock(
  q: AdGuardQuery,
  meta: AdGuardMeta | null,
  _cfg?: unknown,
): "content" | "service" | "silent" {
  if (q.reason && /blockedservice/i.test(q.reason)) return "service";
  if (!meta) return "silent";
  const rule = q.rules?.[0];
  const fid = rule?.filter_list_id;
  if (typeof fid === "number" && meta.contentListIds.has(fid)) return "content";
  if (fid === 0) {
    const cls = meta.userRuleClass.get((rule?.text ?? "").trim());
    if (cls) return cls;
    // A user rule we couldn't map to a section: he added it deliberately, so
    // treat it as content rather than swallow it.
    return "content";
  }
  return "silent";
}

function inQuietHours(cfg: Config): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      hour12: false,
      timeZone: cfg.quietTz,
    }).format(new Date()),
  );
  const { quietStartHour: s, quietEndHour: e } = cfg;
  return s <= e ? hour >= s && hour < e : hour >= s || hour < e;
}

async function dispatchNag(
  api: any,
  cfg: Config,
  event: { domain: string; kind: "content" | "service"; serviceName?: string },
): Promise<void> {
  const nowLocal = new Date().toLocaleString("en-GB", {
    timeZone: cfg.quietTz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  // For a service, name the service ("youtube"), not the raw CDN host
  // (e.g. redirector.googlevideo.com). For content, name the domain.
  const target =
    event.kind === "service" ? event.serviceName || event.domain : event.domain;
  // Minimal prompt — the lean SOUL/USER files carry the posture. A big essay
  // here just makes the small model recite it back as visible "reasoning".
  const prompt = [
    `Mika just hit a block: ${target}${event.kind === "service" ? " (outside its allowed window)" : ""}, ${nowLocal} his time.`,
    "Send him one short line about it — name it, don't shame, just check in. Reply with only that line, nothing else.",
  ].join("\n");

  // Resolve the default agent's primary model (e.g. "ollama/gemma4:e4b")
  // so the embedded agent uses Mika's local Lucy model, not a remote default.
  const primary: string = api.config?.agents?.defaults?.model?.primary ?? "ollama/gemma4:e4b";
  const slashIdx = primary.indexOf("/");
  const provider = slashIdx > 0 ? primary.slice(0, slashIdx) : "ollama";
  const model = slashIdx > 0 ? primary.slice(slashIdx + 1) : primary;

  let text: string | null = null;
  try {
    const sessionId = `lucy-leash-${Date.now()}`;
    const result = await api.runtime.agent.runEmbeddedPiAgent({
      sessionId,
      sessionFile: `/tmp/${sessionId}.json`,
      workspaceDir:
        api.config?.agents?.defaults?.workspace ??
        `${process.env.HOME}/.openclaw/workspace`,
      config: api.config,
      prompt,
      timeoutMs: 30_000,
      runId: sessionId,
      provider,
      model,
      disableTools: true,
    });
    text = defangForTelegram(sanitizeNag(collectText(result)));
  } catch (err: any) {
    api.logger?.warn?.(`lucy-leash: embedded agent failed: ${err?.message ?? err}`);
    return;
  }

  if (!text) {
    api.logger?.warn?.("lucy-leash: LLM returned empty");
    return;
  }

  try {
    const adapter = await api.runtime.channel.outbound.loadAdapter("telegram");
    const send = adapter?.sendText;
    if (!send) {
      api.logger?.warn?.("lucy-leash: telegram outbound adapter unavailable");
      return;
    }
    await send({
      cfg: api.config,
      to: cfg.telegramChatId,
      text,
      accountId: cfg.telegramAccountId,
    });
    api.logger?.info?.(`lucy-leash: nag delivered (domain=${event.domain})`);
  } catch (err: any) {
    api.logger?.warn?.(`lucy-leash: telegram send failed: ${err?.message ?? err}`);
  }
}

/**
 * Strip the junk a small model sometimes leaks around its actual reply: a
 * `<channel|>` marker (keep only what follows the last one), `[[...]]` stage
 * directives like `[[tts:...]]`, leaked "System:" / reasoning lines, and
 * wrapping quotes. Belt-and-suspenders on top of the lean prompt.
 */
export function sanitizeNag(raw: string | null): string | null {
  if (!raw) return null;
  let s = raw;
  const markers = s.match(/<\|?channel\|?>/gi);
  if (markers) {
    const last = markers[markers.length - 1];
    s = s.slice(s.lastIndexOf(last) + last.length);
  }
  s = s.replace(/\[\[[^\]]*\]\]/g, " ");
  s = s
    .split("\n")
    .filter(
      (l) =>
        !/^\s*system\s*:/i.test(l) &&
        !/^\s*\(?(self-correction|analyze the prompt|determine tone|refinement|action\s*:)/i.test(l),
    )
    .join("\n");
  s = s.trim().replace(/^["'`\s]+|["'`\s]+$/g, "").trim();
  return s || null;
}

/**
 * Break domain/URL auto-linking so Telegram won't turn the nag into a clickable
 * link AND pull a preview thumbnail of the blocked site into the chat (the last
 * thing Mika needs to see). Inserts a zero-width space after each dot in any
 * domain/URL — invisible to him, but Telegram no longer recognizes it as a link.
 */
export function defangForTelegram(s: string | null): string | null {
  if (!s) return s;
  return s.replace(
    /(https?:\/\/)?([a-z0-9-]+\.)+[a-z]{2,}(\/[^\s]*)?/gi,
    (m) => m.replace(/\./g, ".​"),
  );
}

function collectText(result: any): string | null {
  if (!result) return null;
  if (typeof result === "string") return result.trim() || null;
  const payloads = result.payloads ?? result.output ?? [];
  if (Array.isArray(payloads)) {
    const parts: string[] = [];
    for (const p of payloads) {
      if (typeof p === "string") parts.push(p);
      else if (p && typeof p === "object") {
        if (typeof p.text === "string") parts.push(p.text);
        else if (typeof p.content === "string") parts.push(p.content);
      }
    }
    const joined = parts.join("").trim();
    if (joined) return joined;
  }
  if (typeof result.text === "string") return result.text.trim() || null;
  return null;
}
