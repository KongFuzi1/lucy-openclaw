import { Type, type Static } from "typebox";
import { definePluginEntry, jsonResult } from "openclaw/plugin-sdk/core";
import { dispatchGatewayMethod } from "openclaw/plugin-sdk/gateway-method-runtime";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Lucy Scheduler
 *
 * Wraps OpenClaw's built-in cron so Lucy sees a small audience-tagged tool
 * surface (remind / lucy_does_later / list_reminders / delete_reminder) and
 * never has to think about who a fired reminder is for. Each scheduling tool
 * prepends an audience label and a mode label to the cron payload at *write*
 * time; Lucy's prompt teaches her what those labels mean at *read* time.
 *
 * Why the HTTP loopback under the hood: OpenClaw gates `dispatchGatewayMethod`
 * (the only in-process cron CRUD API) behind a scope flag that's set only
 * inside HTTP route handlers registered with `gatewayRuntimeScopeSurface:
 * "trusted-operator"`. So we register our own loopback-only route and have
 * each tool fetch it. Tools stay tiny and clean; the workaround stays hidden.
 */

const MAX_TEXT_CHARS = 500;
const DEFAULT_TZ = "Europe/Tallinn";
const USER_LABEL = "USER";
const RPC_PATH = "/lucy-scheduler/rpc";
const ALLOWED_METHODS = new Set(["cron.add", "cron.list", "cron.remove"]);

const RemindParams = Type.Object({
  to: Type.String({
    description: "Contact name from the plugin's contacts map. Resolves to a Telegram chat.",
  }),
  text: Type.String({
    description: "Message the recipient sees. Lucy writes this herself.",
  }),
  mode: Type.Optional(
    Type.Union(
      [Type.Literal("verbatim"), Type.Literal("rewrite"), Type.Literal("link-rewrite")],
      {
        description:
          "verbatim = send the text exactly. rewrite = riff fresh in her voice when the cron fires. link-rewrite = keep any URLs/codes exact, rewrite the framing around them. Default: rewrite.",
      },
    ),
  ),
  cron: Type.Optional(
    Type.String({ description: "5-field cron expression, e.g. '0 8 * * *' for daily 08:00." }),
  ),
  at: Type.Optional(
    Type.String({ description: "Absolute ISO timestamp for a one-shot fire." }),
  ),
  every_ms: Type.Optional(
    Type.Integer({ description: "Repeat interval in milliseconds." }),
  ),
  tz: Type.Optional(
    Type.String({ description: "IANA timezone for cron schedules. Defaults to Europe/Tallinn." }),
  ),
});

const SelfParams = Type.Object({
  text: Type.String({ description: "Directive Lucy will act on when the cron fires." }),
  cron: Type.Optional(Type.String()),
  at: Type.Optional(Type.String()),
  every_ms: Type.Optional(Type.Integer()),
  tz: Type.Optional(Type.String()),
});

const ListParams = Type.Object({
  active_only: Type.Optional(
    Type.Boolean({ description: "If true, hide disabled jobs. Defaults to true." }),
  ),
});

const DeleteParams = Type.Object({
  id: Type.String({ description: "Job id from list_reminders." }),
});

type RemindParamsT = Static<typeof RemindParams>;
type SelfParamsT = Static<typeof SelfParams>;
type ListParamsT = Static<typeof ListParams>;
type DeleteParamsT = Static<typeof DeleteParams>;
type Mode = "verbatim" | "rewrite" | "link-rewrite";

type Schedule =
  | { kind: "cron"; expr: string; tz?: string }
  | { kind: "at"; at: string }
  | { kind: "every"; everyMs: number };

const ContactSchema = Type.Object({
  channel: Type.String({ description: "Channel id, e.g. 'telegram', 'email', 'discord'." }),
  address: Type.String({ description: "Channel-specific destination (chat id, email address, etc.)." }),
  accountId: Type.Optional(
    Type.String({ description: "Account id for the channel (e.g. the sending bot/account). Falls back to defaultAccounts[channel]." }),
  ),
});

const ConfigSchema = Type.Object({
  contacts: Type.Record(Type.String(), ContactSchema, {
    description: "Map of contact name -> {channel, address, accountId?}. Names are case-insensitive in tool calls.",
  }),
  defaultAccounts: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description: "Optional per-channel default account id (e.g. {telegram: 'lucy'}).",
    }),
  ),
  principal: Type.Optional(
    Type.String({
      description:
        "Name of the principal contact. Messages to this contact get labelled [TO:USER]; everyone else gets [TO:<NAME>].",
    }),
  ),
  agentId: Type.Optional(Type.String()),
  defaultTz: Type.Optional(Type.String()),
});

type Contact = Static<typeof ContactSchema>;
type ConfigT = Static<typeof ConfigSchema>;

export default definePluginEntry({
  id: "lucy-scheduler",
  name: "Lucy Scheduler",
  description: "Schedule future Telegram messages to contacts, or future tasks for Lucy.",
  register(api: any) {
    const cfg = readPluginConfig(api);
    if (!cfg) return;

    const gatewayPort = api.config?.gateway?.port ?? 18789;
    const gatewayToken = extractToken(api.config?.gateway?.auth?.token);

    // HTTP route that owns the cron-dispatch scope. Tools fetch this loopback
    // to mutate cron state without needing the scope themselves.
    api.registerHttpRoute({
      path: RPC_PATH,
      auth: "gateway",
      match: "exact",
      gatewayRuntimeScopeSurface: "trusted-operator",
      handler: makeRpcHandler(api),
    });

    api.registerTool({
      name: "remind",
      label: "Remind contact",
      description:
        "Queue a Telegram message to a contact for a future time. `to` is a contact name. `text` is the message they receive. `mode` controls whether the text is sent verbatim, rewritten fresh at fire time, or rewritten around its links.",
      parameters: RemindParams,
      execute: async (_toolCallId: string, params: unknown) =>
        jsonResult(await submitRemind(params as RemindParamsT, cfg, gatewayPort, gatewayToken)),
    });

    api.registerTool({
      name: "lucy_does_later",
      label: "Schedule own task",
      description:
        "Queue a directive for Lucy to perform at a future time. `text` is the directive Lucy will act on when the cron fires.",
      parameters: SelfParams,
      execute: async (_toolCallId: string, params: unknown) =>
        jsonResult(await submitSelf(params as SelfParamsT, cfg, gatewayPort, gatewayToken)),
    });

    api.registerTool({
      name: "list_reminders",
      label: "List scheduled jobs",
      description:
        "List ALL scheduled cron jobs in OpenClaw (reminders, self-tasks, anything cron). Reminders ARE cron jobs — there is no other system-level list. Returns id, name, schedule, next-run time, audience (to), mode, channel, and full message body.",
      parameters: ListParams,
      execute: async (_toolCallId: string, params: unknown) =>
        jsonResult(await listJobs(params as ListParamsT, gatewayPort, gatewayToken, cfg)),
    });

    api.registerTool({
      name: "delete_reminder",
      label: "Delete scheduled job",
      description: "Delete ANY scheduled cron job by id (reminder or self-task — they're the same thing). Use list_reminders first to find the id.",
      parameters: DeleteParams,
      execute: async (_toolCallId: string, params: unknown) =>
        jsonResult(await deleteJob(params as DeleteParamsT, gatewayPort, gatewayToken)),
    });

    api.logger?.info?.("lucy-scheduler: ready");
  },
});

function makeRpcHandler(api: any) {
  return async function rpcHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if ((req.method ?? "GET").toUpperCase() !== "POST") {
      res.statusCode = 405;
      res.setHeader("Allow", "POST");
      res.end();
      return true;
    }
    let body: { method?: string; params?: unknown };
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      sendJson(res, 400, { ok: false, error: { code: "INVALID_JSON", message: String(err) } });
      return true;
    }
    const method = body.method;
    if (typeof method !== "string" || !ALLOWED_METHODS.has(method)) {
      sendJson(res, 403, {
        ok: false,
        error: { code: "METHOD_NOT_ALLOWED", message: `method ${method} not allowed` },
      });
      return true;
    }
    try {
      const result = await dispatchGatewayMethod(method, body.params);
      sendJson(res, 200, result);
    } catch (err: any) {
      api.logger?.warn?.(`lucy-scheduler: dispatch ${method} failed: ${err?.message ?? err}`);
      sendJson(res, 500, {
        ok: false,
        error: { code: "DISPATCH_FAILED", message: err?.message ?? String(err) },
      });
    }
    return true;
  };
}

async function submitRemind(
  params: RemindParamsT,
  cfg: ConfigT,
  port: number,
  token: string | undefined,
) {
  const text = validateText(params.text);
  const schedule = parseSchedule(params, cfg.defaultTz);
  const { name: contactName, contact } = resolveContact(params.to, cfg.contacts);
  const accountId =
    contact.accountId ?? cfg.defaultAccounts?.[contact.channel] ?? undefined;
  const mode: Mode = params.mode ?? "rewrite";
  const labelName = isPrincipal(contactName, cfg.principal) ? USER_LABEL : contactName.toUpperCase();
  const message = `[TO:${labelName}] [${labelFor(mode)}]\n${text}`;
  const delivery: Record<string, unknown> = {
    mode: "announce",
    to: `${contact.channel}:${contact.address}`,
    channel: contact.channel,
  };
  if (accountId) delivery.accountId = accountId;
  const cronParams: Record<string, unknown> = {
    name: `remind ${contactName} (${contact.channel}): ${truncate(text, 40)}`,
    schedule,
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message },
    delivery,
    agentId: cfg.agentId ?? "main",
  };
  const res = await rpc("cron.add", cronParams, port, token);
  return {
    ok: true,
    jobId: (res.payload as any)?.job?.id,
    audience: contactName,
    label: labelName,
    channel: contact.channel,
    mode,
    schedule,
  };
}

async function submitSelf(
  params: SelfParamsT,
  cfg: ConfigT,
  port: number,
  token: string | undefined,
) {
  const text = validateText(params.text);
  const schedule = parseSchedule(params, cfg.defaultTz);
  const message = `[TO:LUCY]\n${text}`;
  const cronParams: Record<string, unknown> = {
    name: `lucy task: ${truncate(text, 40)}`,
    schedule,
    sessionTarget: "isolated",
    wakeMode: "now",
    payload: { kind: "agentTurn", message },
    agentId: cfg.agentId ?? "main",
  };
  const res = await rpc("cron.add", cronParams, port, token);
  return {
    ok: true,
    jobId: (res.payload as any)?.job?.id,
    audience: "lucy",
    label: "LUCY",
    mode: "self",
    schedule,
  };
}

async function listJobs(
  params: ListParamsT,
  port: number,
  token: string | undefined,
  cfg: ConfigT,
) {
  const activeOnly = params.active_only ?? true;
  const res = await rpc(
    "cron.list",
    {
      enabled: activeOnly ? "enabled" : "all",
      sortBy: "nextRunAtMs",
      sortDir: "asc",
    },
    port,
    token,
  );
  const payload = (res.payload ?? {}) as {
    jobs?: Array<{
      id: string;
      name: string;
      enabled: boolean;
      schedule: Schedule;
      payload?: { kind: string; message?: string; text?: string };
      delivery?: { channel?: string; to?: string };
      state?: { nextRunAtMs?: number };
    }>;
  };
  const jobs = (payload.jobs ?? []).map((j) => {
    const rawBody = j.payload?.kind === "agentTurn" ? j.payload.message : j.payload?.text;
    const parsed = parseLabels(rawBody ?? "", cfg);
    return {
      id: j.id,
      name: j.name,
      enabled: j.enabled,
      schedule: scheduleSummary(j.schedule),
      nextRunAt: j.state?.nextRunAtMs ? new Date(j.state.nextRunAtMs).toISOString() : null,
      to: parsed.to,
      mode: parsed.mode,
      channel: j.delivery?.channel ?? (parsed.to === "lucy" ? null : "unknown"),
      body: parsed.body,
    };
  });
  return { count: jobs.length, jobs };
}

function parseLabels(
  raw: string,
  cfg: ConfigT,
): { to: string; mode: Mode | null; body: string } {
  const match = raw.match(/^\[TO:([A-Za-z0-9_-]+)\](?:\s+\[([A-Z-]+)\])?\s*\n?([\s\S]*)$/);
  if (!match) {
    return { to: "unknown", mode: null, body: raw.trim() };
  }
  const rawTo = match[1].toLowerCase();
  const rawMode = match[2]?.toLowerCase() ?? null;
  let to = rawTo;
  if (rawTo === "user" && cfg.principal) to = cfg.principal.trim().toLowerCase();
  if (rawTo === "lucy") to = "lucy";
  const mode: Mode | null =
    rawMode === "verbatim" || rawMode === "rewrite" || rawMode === "link-rewrite"
      ? (rawMode as Mode)
      : null;
  return { to, mode, body: (match[3] ?? "").trim() };
}

async function deleteJob(params: DeleteParamsT, port: number, token: string | undefined) {
  const id = params.id.trim();
  if (!id) throw new Error("id is empty.");
  await rpc("cron.remove", { id }, port, token);
  return { ok: true, id };
}

type RpcResult = { ok: boolean; payload?: unknown; error?: { code?: string; message?: string } };

async function rpc(
  method: string,
  params: unknown,
  port: number,
  token: string | undefined,
): Promise<RpcResult> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${port}${RPC_PATH}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ method, params }),
  });
  const text = await res.text();
  let body: RpcResult;
  try {
    body = text ? (JSON.parse(text) as RpcResult) : { ok: res.ok };
  } catch {
    throw new Error(`rpc ${method}: non-json response (status ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok || !body.ok) {
    const code = body.error?.code ?? `HTTP_${res.status}`;
    const msg = body.error?.message ?? res.statusText;
    throw new Error(`${method} failed (${code}): ${msg}`);
  }
  return body;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const LIMIT = 1024 * 1024;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > LIMIT) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function extractToken(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw || undefined;
  if (raw && typeof raw === "object" && "source" in raw) {
    // SecretRef shape — token resolution lives outside our scope; let the
    // gateway auth middleware reject our request and surface the issue.
    return undefined;
  }
  return undefined;
}

function readPluginConfig(api: any): ConfigT | null {
  const entry = api?.config?.plugins?.entries?.["lucy-scheduler"];
  const raw = entry?.config ?? api?.pluginConfig;
  if (!raw || typeof raw !== "object") {
    api.logger?.warn?.("lucy-scheduler: no plugin config (plugins.entries['lucy-scheduler'].config)");
    return null;
  }
  if (!raw.contacts || typeof raw.contacts !== "object") {
    api.logger?.warn?.("lucy-scheduler: contacts map missing — idle");
    return null;
  }
  return raw as ConfigT;
}

function scheduleSummary(s: Schedule | undefined): string {
  if (!s) return "(no schedule)";
  if (s.kind === "cron") return `cron ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
  if (s.kind === "at") return `at ${s.at}`;
  return `every ${s.everyMs}ms`;
}

function labelFor(mode: Mode): string {
  if (mode === "verbatim") return "VERBATIM";
  if (mode === "rewrite") return "REWRITE";
  return "LINK-REWRITE";
}

function isPrincipal(contactName: string, principal: string | undefined): boolean {
  if (!principal) return false;
  return contactName.trim().toLowerCase() === principal.trim().toLowerCase();
}

function parseSchedule(
  p: { cron?: string; at?: string; every_ms?: number; tz?: string },
  defaultTz: string | undefined,
): Schedule {
  const provided = [p.cron, p.at, p.every_ms].filter((v) => v !== undefined && v !== null).length;
  if (provided === 0) {
    throw new Error("schedule required: provide one of `cron`, `at`, or `every_ms`.");
  }
  if (provided > 1) {
    throw new Error("schedule conflict: provide exactly one of `cron`, `at`, or `every_ms`.");
  }
  if (p.cron) {
    return { kind: "cron", expr: p.cron, tz: p.tz ?? defaultTz ?? DEFAULT_TZ };
  }
  if (p.at) {
    return { kind: "at", at: p.at };
  }
  return { kind: "every", everyMs: p.every_ms! };
}

function resolveContact(
  to: string,
  contacts: Record<string, Contact>,
): { name: string; contact: Contact } {
  const want = to.trim().toLowerCase();
  for (const [name, contact] of Object.entries(contacts)) {
    if (name.trim().toLowerCase() === want) {
      return { name: name.trim(), contact };
    }
  }
  const known = Object.keys(contacts).join(", ") || "(none configured)";
  throw new Error(`unknown contact "${to}". Known: ${known}.`);
}

function validateText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error("text is empty.");
  if (trimmed.length > MAX_TEXT_CHARS) {
    throw new Error(`text too long (${trimmed.length} > ${MAX_TEXT_CHARS} chars). Shorten it.`);
  }
  return trimmed;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1).trimEnd() + "...";
}
