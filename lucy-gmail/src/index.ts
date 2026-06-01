import { Type } from "@sinclair/typebox";
import { ImapFlow, type FetchMessageObject, type FetchQueryObject } from "imapflow";
import { simpleParser } from "mailparser";
// @ts-ignore - resolved at runtime by the OpenClaw host
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// ─── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_IMAP_HOST = "imap.gmail.com";
const DEFAULT_IMAP_PORT = 993;
const DEFAULT_MAILBOX = "INBOX";
const DEFAULT_SEARCH_LIMIT = 5;
const DEFAULT_HANDLED_PREFIX = "Lucy";
const DEFAULT_SINCE_DAYS = 30;
const BODY_TEXT_LIMIT = 4000;
const FETCH_CANDIDATES_CAP = 500;
const SEARCH_FETCH_TIMEOUT_MS = 30_000;
const IMAP_CONNECT_TIMEOUT_MS = 10_000;
const IMAP_RETRY_ATTEMPTS = 3;
const IMAP_RETRY_DELAYS_MS = [100, 500, 2000] as const;

// ─── Config ───────────────────────────────────────────────────────────────────

interface SenderEntry { address: string }

interface RawConfig {
  username?: string;
  appPassword?: string;
  principal?: string;
  senders?: Record<string, SenderEntry>;
  imap?: { host?: string; port?: number; secure?: boolean };
  defaultMailbox?: string;
  defaultSearchLimit?: number;
  handledLabelPrefix?: string;
}

interface NormalizedConfig {
  username: string;
  appPassword: string;
  principal?: string;
  senders: Record<string, SenderEntry>;
  imap: { host: string; port: number; secure: boolean };
  defaultMailbox: string;
  defaultSearchLimit: number;
  handledLabelPrefix: string;
}

function normalizeConfig(input: RawConfig): NormalizedConfig {
  if (!input.username || !input.username.includes("@")) {
    throw new Error("lucy-gmail: 'username' must be a full email address");
  }
  if (!input.appPassword) {
    throw new Error("lucy-gmail: 'appPassword' is required");
  }
  return {
    username: input.username,
    appPassword: input.appPassword.replace(/\s+/g, ""),
    principal: input.principal,
    senders: input.senders ?? {},
    imap: {
      host: input.imap?.host ?? DEFAULT_IMAP_HOST,
      port: input.imap?.port ?? DEFAULT_IMAP_PORT,
      secure: input.imap?.secure ?? true,
    },
    defaultMailbox: input.defaultMailbox ?? DEFAULT_MAILBOX,
    defaultSearchLimit: input.defaultSearchLimit ?? DEFAULT_SEARCH_LIMIT,
    handledLabelPrefix: (input.handledLabelPrefix ?? DEFAULT_HANDLED_PREFIX).replace(/\/+$/, ""),
  };
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function htmlToText(html: string): string {
  if (!html) return "";
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<\/(?:p|div|li|tr|h[1-6])[^>]*>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function formatAddress(addr: { name?: string; address?: string } | undefined): string {
  if (!addr) return "";
  if (addr.name && addr.address) return `${addr.name} <${addr.address}>`;
  return addr.address ?? addr.name ?? "";
}

function formatAddressList(list: { name?: string; address?: string }[] | undefined): string {
  if (!list || list.length === 0) return "";
  return list.map(formatAddress).filter(Boolean).join(", ");
}

function parseDate(value: string | null | undefined): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.valueOf()) ? undefined : d;
}

function isGmailHost(host: string): boolean {
  return /(?:^|\.)gmail\.com$/i.test(host) || /(?:^|\.)googlemail\.com$/i.test(host);
}

// Category labels are user-meaningful and round-trip through Gmail labels, so
// keep them filesystem-safe but human-readable. Strip /, \, control chars, cap len.
function sanitizeCategory(raw: string): string {
  const cleaned = raw.replace(/[\/\\\0\r\n]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) throw new Error("category is empty after sanitization");
  return cleaned.length > 60 ? cleaned.slice(0, 60).trim() : cleaned;
}

// ─── IMAP helpers ─────────────────────────────────────────────────────────────

function buildImapSequenceSet(uids: number[]): string {
  if (!uids.length) return "";
  const sorted = [...uids].sort((a, b) => a - b);
  const ranges: string[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) end = sorted[i];
    else { ranges.push(start === end ? String(start) : `${start}:${end}`); start = sorted[i]; end = sorted[i]; }
  }
  ranges.push(start === end ? String(start) : `${start}:${end}`);
  return ranges.join(",");
}

async function withImapClient<T>(cfg: NormalizedConfig, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < IMAP_RETRY_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, IMAP_RETRY_DELAYS_MS[attempt - 1]));
    const client = new ImapFlow({
      host: cfg.imap.host,
      port: cfg.imap.port,
      secure: cfg.imap.secure,
      auth: { user: cfg.username, pass: cfg.appPassword },
      logger: false,
    });
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`IMAP connect timed out after ${IMAP_CONNECT_TIMEOUT_MS}ms`)), IMAP_CONNECT_TIMEOUT_MS)
        ),
      ]);
      try { return await fn(client); }
      finally { try { await client.logout(); } catch { /* best-effort */ } }
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable = /connection not available|connect timed out|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|socket|network/i.test(msg);
      if (!retryable || attempt === IMAP_RETRY_ATTEMPTS - 1) throw err;
      try { client.close(); } catch { /* ignore */ }
    }
  }
  throw lastErr;
}

async function withMailboxLock<T>(client: ImapFlow, mailbox: string, fn: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(mailbox);
  try { return await fn(); }
  finally { lock.release(); }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

// ─── Gmail extension helpers ──────────────────────────────────────────────────
// imapflow has no typings for X-GM-EXT-1. `as any` isolated here.

function getImapCapabilities(client: ImapFlow): string[] {
  try {
    const caps: unknown = (client as any).serverInfo?.capability;
    return Array.isArray(caps) ? caps.map(String) : [];
  } catch { return []; }
}

function clientHasGmailExt(client: ImapFlow): boolean {
  return getImapCapabilities(client).some((c) => /X-GM-EXT-1/i.test(c));
}

function getGmailLabels(item: FetchMessageObject): string[] {
  const labels = (item as any).labels;
  if (!labels) return [];
  if (Array.isArray(labels)) return labels.map(String);
  if (labels instanceof Set) return Array.from(labels).map(String);
  return [];
}

function buildFetchQuery(
  base: FetchQueryObject,
  ext: { bodyStructure?: boolean; labels?: boolean } = {}
): FetchQueryObject {
  const q: any = { ...base };
  if (ext.bodyStructure) q.bodyStructure = true;
  if (ext.labels) q.labels = true;
  return q as FetchQueryObject;
}

// ─── Envelope: [FROM:X] [UNREAD/READ] [CATEGORY] ──────────────────────────────

const USER_LABEL = "USER";
const UNKNOWN_LABEL = "UNKNOWN";

function resolveFromLabel(fromText: string, cfg: NormalizedConfig): string {
  const hay = fromText.toLowerCase();
  if (cfg.principal && hay.includes(cfg.principal.toLowerCase())) return USER_LABEL;
  for (const [name, sender] of Object.entries(cfg.senders)) {
    if (sender.address && hay.includes(sender.address.toLowerCase())) {
      return name.toUpperCase().replace(/\s+/g, "_");
    }
  }
  return UNKNOWN_LABEL;
}

function extractCategory(labels: string[], cfg: NormalizedConfig): string | undefined {
  const prefix = `${cfg.handledLabelPrefix}/`;
  for (const lbl of labels) {
    if (lbl.startsWith(prefix)) return lbl.slice(prefix.length).toUpperCase().replace(/\s+/g, "_");
  }
  return undefined;
}

function envelopeTags(m: MessageSummary): string {
  const parts = [
    `[FROM:${m.fromLabel}]`,
    `[${m.unread ? "UNREAD" : "READ"}]`,
  ];
  if (m.category) parts.push(`[${m.category}]`);
  return parts.join(" ");
}

// ─── Data model ───────────────────────────────────────────────────────────────

interface MessageSummary {
  uid: number;
  subject: string;
  from: string;
  fromLabel: string;
  date: string | null;
  preview: string;
  unread: boolean;
  category: string | undefined;
  messageId: string | undefined;
}

interface FullMessage extends MessageSummary {
  to: string;
  cc: string;
  bodyText: string;
  bodySource: "text" | "html-fallback" | "none";
}

async function readSourceText(source: unknown): Promise<string> {
  if (!source) return "";
  if (Buffer.isBuffer(source)) return source.toString("utf8");
  const chunks: Buffer[] = [];
  for await (const chunk of source as AsyncIterable<Buffer>) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function toSummary(item: FetchMessageObject, bodyText: string, cfg: NormalizedConfig): MessageSummary {
  const flags = Array.from(item.flags ?? []).map(String);
  const fromText = formatAddressList(item.envelope?.from);
  return {
    uid: Number(item.uid),
    subject: item.envelope?.subject ?? "",
    from: fromText,
    fromLabel: resolveFromLabel(fromText, cfg),
    date: item.internalDate ? new Date(item.internalDate).toISOString() : null,
    preview: truncate(compactWhitespace(bodyText) || compactWhitespace(item.envelope?.subject ?? "") || "", 200),
    unread: !flags.includes("\\Seen"),
    category: extractCategory(getGmailLabels(item), cfg),
    messageId: Array.isArray(item.envelope?.messageId) ? item.envelope?.messageId[0] : item.envelope?.messageId,
  };
}

async function toFullMessage(item: FetchMessageObject, cfg: NormalizedConfig): Promise<FullMessage> {
  const parsed = await simpleParser(await readSourceText(item.source));
  const textBody = (parsed.text ?? "").trim();
  const html = typeof parsed.html === "string" ? parsed.html : undefined;
  let bodyText = textBody;
  let bodySource: FullMessage["bodySource"] = textBody ? "text" : "none";
  if (!bodyText && html) {
    bodyText = htmlToText(html);
    if (bodyText) bodySource = "html-fallback";
  }
  const summary = toSummary(item, bodyText, cfg);
  return {
    ...summary,
    to: formatAddressList(item.envelope?.to),
    cc: formatAddressList(item.envelope?.cc),
    bodyText,
    bodySource,
  };
}

// ─── Search ───────────────────────────────────────────────────────────────────

function normalizeGmailDate(v: string): string {
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(v)) return v;
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(v)) return v.replace(/\//g, "-");
  return v;
}

// Minimal operator set for E4B: from:, subject:, is:unread/read, since:/after:, before:.
function extractGmailOperators(query: string): { remaining: string; parsed: Partial<SearchParams> } {
  const parsed: any = {};
  const ranges: Array<[number, number]> = [];
  const opRe = /(\w+):(?:"([^"]+)"|(\S+))/g;
  let m: RegExpExecArray | null;
  while ((m = opRe.exec(query)) !== null) {
    const key = m[1].toLowerCase();
    const value = m[2] !== undefined ? m[2] : m[3];
    let consumed = false;
    switch (key) {
      case "from":    if (parsed.from === undefined)    { parsed.from = value; consumed = true; } break;
      case "subject": if (parsed.subject === undefined) { parsed.subject = value; consumed = true; } break;
      case "is":
        if (/^unread$/i.test(value))      { parsed.unread = true; consumed = true; }
        else if (/^read$/i.test(value))   { parsed.unread = false; consumed = true; }
        break;
      case "before": if (parsed.before === undefined) { parsed.before = normalizeGmailDate(value); consumed = true; } break;
      case "after":
      case "since":  if (parsed.since === undefined)  { parsed.since = normalizeGmailDate(value); consumed = true; } break;
    }
    if (consumed) ranges.push([m.index, m.index + m[0].length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  let remaining = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) remaining += query.slice(cursor, start);
    cursor = end;
  }
  if (cursor < query.length) remaining += query.slice(cursor);
  return { remaining: remaining.replace(/\s+/g, " ").trim(), parsed };
}

function parseQueryGroups(query: string | undefined): string[][] {
  if (!query?.trim()) return [];
  return query
    .trim()
    .split(/\s+OR\s+/i)
    .map((g) => g.split(/\s+/).filter((t) => t && !/^(?:AND|OR)$/i.test(t)))
    .filter((g) => g.length > 0);
}

interface SearchParams {
  query?: string;
  from?: string;
  subject?: string;
  unread?: boolean;
  since?: string;
  before?: string;
  limit?: number;
}

function resolveSearchParams(params: SearchParams): SearchParams {
  let effective = params;
  if (params.query) {
    const { remaining, parsed } = extractGmailOperators(params.query);
    effective = {
      ...params,
      from: params.from ?? parsed.from,
      subject: params.subject ?? parsed.subject,
      unread: params.unread ?? parsed.unread,
      since: params.since ?? parsed.since,
      before: params.before ?? parsed.before,
      query: remaining || undefined,
    };
  }
  // Default to last 30 days when nothing temporal — avoids full-mailbox scans.
  if (!effective.since && !effective.before) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - DEFAULT_SINCE_DAYS);
    effective = { ...effective, since: cutoff.toISOString() };
  }
  return effective;
}

function buildServerCriteria(params: SearchParams): any {
  const c: any = {};
  if (params.from) c.from = params.from;
  if (params.subject) c.subject = params.subject;
  if (params.unread === true) c.unseen = true;
  if (params.unread === false) c.seen = true;
  const sinceDate = parseDate(params.since);
  if (sinceDate) c.since = sinceDate;
  const beforeDate = parseDate(params.before);
  if (beforeDate) c.before = beforeDate;
  return c;
}

// ─── Runtime ──────────────────────────────────────────────────────────────────

function createRuntime(cfg: NormalizedConfig) {
  return {
    async searchMessages(params: SearchParams): Promise<MessageSummary[]> {
      const effective = resolveSearchParams(params);
      const mailbox = cfg.defaultMailbox;
      const limit = Math.min(effective.limit ?? cfg.defaultSearchLimit, 50);
      const queryGroups = parseQueryGroups(effective.query);
      const needsBody = queryGroups.length > 0;

      return withImapClient(cfg, (client) =>
        withMailboxLock(client, mailbox, async () => {
          const criteria = buildServerCriteria(effective);
          const matchedRaw = (await client.search(criteria, { uid: true })) ?? [];
          const matchedUids: number[] = (Array.isArray(matchedRaw) ? matchedRaw : []).map(Number);
          if (!matchedUids.length) return [];

          const fetchTargets = matchedUids.length > FETCH_CANDIDATES_CAP
            ? [...matchedUids].sort((a, b) => b - a).slice(0, FETCH_CANDIDATES_CAP)
            : matchedUids;

          const fetchQuery = buildFetchQuery(
            { uid: true, envelope: true, flags: true, internalDate: true },
            { labels: true }
          );
          if (needsBody) (fetchQuery as any).source = true;

          const matches: MessageSummary[] = [];
          const deadline = Date.now() + SEARCH_FETCH_TIMEOUT_MS;

          try {
            for await (const item of client.fetch(buildImapSequenceSet(fetchTargets), fetchQuery, { uid: true })) {
              if (Date.now() > deadline) break;
              let bodyText = "";
              if (needsBody && item.source) {
                const parsed = await withTimeout(
                  simpleParser(await readSourceText(item.source)),
                  Math.max(1000, deadline - Date.now()),
                  "simpleParser"
                );
                const textBody = (parsed.text ?? "").trim();
                bodyText = textBody || (typeof parsed.html === "string" ? htmlToText(parsed.html) : "");
              }
              const summary = toSummary(item, bodyText, cfg);
              if (queryGroups.length > 0) {
                const haystack = `${summary.subject} ${summary.from} ${bodyText}`.toLowerCase();
                if (!queryGroups.some((group) => group.every((term) => haystack.includes(term.toLowerCase())))) continue;
              }
              matches.push(summary);
            }
          } catch (err) {
            if (!(err instanceof Error && /timed out/i.test(err.message))) throw err;
          }

          matches.sort((a, b) => (parseDate(b.date)?.valueOf() ?? 0) - (parseDate(a.date)?.valueOf() ?? 0));
          return matches.slice(0, limit);
        })
      );
    },

    async getMessage(uid: number): Promise<FullMessage> {
      return withImapClient(cfg, (client) =>
        withMailboxLock(client, cfg.defaultMailbox, async () => {
          const fetchQuery = buildFetchQuery(
            { uid: true, envelope: true, flags: true, internalDate: true, source: true },
            { labels: true }
          );
          const item = await client.fetchOne(String(uid), fetchQuery, { uid: true });
          if (!item) throw new Error(`Message uid ${uid} not found in ${cfg.defaultMailbox}`);
          return toFullMessage(item, cfg);
        })
      );
    },

    // Atomically: ensure `<prefix>/<category>` label exists, COPY message there
    // (in Gmail IMAP, COPY = apply label), and mark \Seen. One decision = one button.
    // imapflow returns `false` (not an error) when a UID doesn't exist, so we
    // check return values and re-fetch labels to verify the label actually landed.
    async handleMail(uid: number, category: string): Promise<{ uid: number; label: string; category: string }> {
      const safeCategory = sanitizeCategory(category);
      const label = `${cfg.handledLabelPrefix}/${safeCategory}`;
      return withImapClient(cfg, async (client) => {
        try { await client.mailboxCreate(label); } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!/exists/i.test(msg)) throw err;
        }
        await withMailboxLock(client, cfg.defaultMailbox, async () => {
          const copyResult = await client.messageCopy(String(uid), label, { uid: true });
          if (!copyResult) {
            throw new Error(`Failed to apply label "${label}" to uid ${uid} — message not found or already labeled-and-gone.`);
          }
          const flagResult = await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
          if (!flagResult) {
            throw new Error(`Applied label "${label}" to uid ${uid} but failed to mark \\Seen.`);
          }
          const verify = await client.fetchOne(
            String(uid),
            buildFetchQuery({ uid: true, flags: true }, { labels: true }),
            { uid: true }
          );
          if (!verify) {
            throw new Error(`Post-write verify failed: uid ${uid} not fetchable.`);
          }
          const labels = getGmailLabels(verify);
          if (!labels.includes(label)) {
            throw new Error(`Post-write verify failed: label "${label}" not present on uid ${uid} (current labels: ${labels.join(", ") || "none"}).`);
          }
        });
        return { uid, label, category: safeCategory };
      });
    },

    // Exposed only so register() can warn at startup if Gmail extension is missing.
    async serverSupportsGmailExt(): Promise<boolean> {
      return withImapClient(cfg, async (client) => clientHasGmailExt(client));
    },
  };
}

// ─── Formatters ───────────────────────────────────────────────────────────────

function formatSummary(m: MessageSummary): string {
  return [
    envelopeTags(m),
    `uid: ${m.uid}`,
    `date: ${m.date ?? "?"}`,
    `from: ${m.from}`,
    `subject: ${m.subject}`,
    `preview: ${m.preview}`,
  ].join("\n");
}

function formatMessageList(messages: MessageSummary[]): string {
  if (!messages.length) return "(no mail)";
  return messages.map(formatSummary).join("\n\n");
}

function formatFullMessage(m: FullMessage): string {
  const lines = [
    envelopeTags(m),
    `uid: ${m.uid}`,
    `date: ${m.date ?? "?"}`,
    `from: ${m.from}`,
    `to: ${m.to}`,
  ];
  if (m.cc) lines.push(`cc: ${m.cc}`);
  lines.push(`subject: ${m.subject}`, "", "---", "");
  lines.push(truncate(m.bodyText || "(empty)", BODY_TEXT_LIMIT));
  if (m.bodySource === "html-fallback") lines.push("", "(body extracted from html)");
  return lines.join("\n");
}

function toolTextResult<T extends Record<string, unknown>>(text: string, details: T) {
  return { content: [{ type: "text" as const, text }], details };
}

// ─── Plugin entry ─────────────────────────────────────────────────────────────

export default definePluginEntry({
  id: "lucy-gmail",
  name: "Lucy Gmail",
  description: "Lucy's eyes on Mika's inbox. Read-only Gmail, never sends.",
  register(api: any) {
    const cfg = normalizeConfig((api.pluginConfig ?? {}) as RawConfig);
    const runtime = createRuntime(cfg);

    if (!isGmailHost(cfg.imap.host)) {
      api.logger?.warn?.("lucy-gmail: non-Gmail IMAP host — handle_mail labels still work as folders but [CATEGORY] tag and label semantics assume Gmail.");
    }

    api.registerTool({
      name: "search_mail",
      label: "Skim mailbox",
      description:
        "Skim Mika's inbox. Each result starts with [FROM:X] [UNREAD/READ] [CATEGORY?]. Use this first to decide what's worth opening. `query` accepts free text plus inline ops: from:, subject:, is:unread, is:read, since:YYYY-MM-DD, before:YYYY-MM-DD. Defaults to last 30 days when no date filter.",
      parameters: Type.Object({
        query: Type.Optional(Type.String({ minLength: 1 })),
        from: Type.Optional(Type.String({ minLength: 1 })),
        subject: Type.Optional(Type.String({ minLength: 1 })),
        unread: Type.Optional(Type.Boolean()),
        since: Type.Optional(Type.String({ minLength: 1 })),
        before: Type.Optional(Type.String({ minLength: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      }, { additionalProperties: false }),
      async execute(_id: unknown, params: SearchParams) {
        const messages = await runtime.searchMessages(params);
        return toolTextResult(formatMessageList(messages), { status: "ok", count: messages.length, messages });
      },
    });

    api.registerTool({
      name: "read_mail",
      label: "Read one",
      description:
        "Read one message by uid. Returns the same [FROM:X] [UNREAD/READ] [CATEGORY?] envelope as search_mail, plus full body (HTML auto-stripped to text). Use after search_mail when a result looks worth opening.",
      parameters: Type.Object({
        uid: Type.Integer({ minimum: 1 }),
      }, { additionalProperties: false }),
      async execute(_id: unknown, params: { uid: number }) {
        const message = await runtime.getMessage(params.uid);
        return toolTextResult(formatFullMessage(message), { status: "ok", message });
      },
    });

    api.registerTool({
      name: "handle_mail",
      label: "Mark handled",
      description:
        "Mark a message handled by tagging it with a category. Applies Gmail label `Lucy/<Category>` and marks it read. This is a LABEL only — it does NOT move the message to Gmail's Spam or Trash folders (you have no tool for that). Use after you've decided what to do with it (forwarded it to a reminder, added to calendar, or ignored). Category is free-form — pick something Mika will recognize when he sees it in Gmail (e.g. Job, Bills, Family, Junk).",
      parameters: Type.Object({
        uid: Type.Integer({ minimum: 1 }),
        category: Type.String({ minLength: 1, maxLength: 60 }),
      }, { additionalProperties: false }),
      async execute(_id: unknown, params: { uid: number; category: string }) {
        const result = await runtime.handleMail(params.uid, params.category);
        return toolTextResult(
          `Handled uid ${result.uid} → ${result.label}`,
          { status: "handled", ...result }
        );
      },
    });

    api.logger?.info?.("lucy-gmail: ready");
  },
});
