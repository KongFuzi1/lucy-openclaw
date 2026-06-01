#!/usr/bin/env node

// index.ts
import { Buffer as Buffer2 } from "buffer";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// src/config.ts
var NoInstancesError = class extends Error {
  constructor() {
    super("No AdGuard instances configured. Set ADGUARD_<NAME>_URL/USERNAME/PASSWORD for at least one instance.");
    this.name = "NoInstancesError";
  }
};
var UnknownInstanceError = class extends Error {
  constructor(name, known) {
    super(`Unknown AdGuard instance: ${name}. Known: ${known.join(", ") || "(none)"}.`);
    this.name = "UnknownInstanceError";
  }
};
var PartialInstanceConfigError = class extends Error {
  constructor(name, missing) {
    super(
      `Partial AdGuard instance config for '${name}': missing ${missing.join(", ")}. Set ADGUARD_${name.toUpperCase()}_URL, ADGUARD_${name.toUpperCase()}_USERNAME, and ADGUARD_${name.toUpperCase()}_PASSWORD together, or unset all three.`
    );
    this.name = "PartialInstanceConfigError";
  }
};
var UnknownDefaultInstanceError = class extends Error {
  constructor(name, known) {
    super(
      `ADGUARD_DEFAULT_INSTANCE is set to '${name}', but no such instance is configured. Known: ${known.join(", ") || "(none)"}.`
    );
    this.name = "UnknownDefaultInstanceError";
  }
};
function resolveInstances(env) {
  const instances = {};
  const candidateNames = /* @__PURE__ */ new Set();
  const SUFFIX_RE = /^ADGUARD_([A-Z0-9_]+)_(URL|USERNAME|PASSWORD)$/;
  for (const key of Object.keys(env)) {
    const m = SUFFIX_RE.exec(key);
    if (!m) continue;
    if (env[key] === void 0 || env[key] === "") continue;
    candidateNames.add(m[1]);
  }
  for (const upperName of candidateNames) {
    const name = upperName.toLowerCase();
    const url = env[`ADGUARD_${upperName}_URL`];
    const username = env[`ADGUARD_${upperName}_USERNAME`];
    const password = env[`ADGUARD_${upperName}_PASSWORD`];
    const missing = [];
    if (!url) missing.push("URL");
    if (!username) missing.push("USERNAME");
    if (!password) missing.push("PASSWORD");
    if (missing.length > 0) {
      throw new PartialInstanceConfigError(name, missing);
    }
    instances[name] = { url, username, password };
  }
  if (Object.keys(instances).length === 0) throw new NoInstancesError();
  const explicitDefault = env.ADGUARD_DEFAULT_INSTANCE?.toLowerCase();
  if (explicitDefault) {
    if (!instances[explicitDefault]) {
      throw new UnknownDefaultInstanceError(explicitDefault, Object.keys(instances));
    }
    return { instances, defaultInstance: explicitDefault };
  }
  const defaultInstance = instances.primary ? "primary" : Object.keys(instances).sort()[0];
  return { instances, defaultInstance };
}
function getInstanceConfig(cfg, name) {
  const resolved = (name ?? cfg.defaultInstance).toLowerCase();
  const inst = cfg.instances[resolved];
  if (!inst) throw new UnknownInstanceError(resolved, Object.keys(cfg.instances));
  return inst;
}

// src/adguard-client.ts
var AdGuardClientError = class extends Error {
  constructor(status, message) {
    super(`AdGuard ${status}: ${message}`);
    this.status = status;
    this.name = "AdGuardClientError";
  }
  status;
};
var AdGuardUnreachableError = class extends Error {
  constructor(cause) {
    super(`AdGuard unreachable: ${cause}`);
    this.name = "AdGuardUnreachableError";
  }
};
var AdGuardClient = class {
  constructor(cfg, opts = {}) {
    this.cfg = cfg;
    this.authHeader = "Basic " + Buffer.from(`${cfg.username}:${cfg.password}`).toString("base64");
    this.retryDelayMs = opts.retryDelayMs ?? 1e3;
  }
  cfg;
  authHeader;
  retryDelayMs;
  async get(path) {
    return this.request("GET", path);
  }
  async post(path, body) {
    return this.request("POST", path, body);
  }
  async put(path, body) {
    return this.request("PUT", path, body);
  }
  async request(method, path, body) {
    const url = this.cfg.url.replace(/\/+$/, "") + path;
    const headers = { authorization: this.authHeader };
    let bodyStr;
    if (body !== void 0) {
      headers["content-type"] = "application/json";
      bodyStr = JSON.stringify(body);
    }
    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, { method, headers, body: bodyStr });
        if (res.status >= 200 && res.status < 300) {
          const text = await res.text();
          return text ? JSON.parse(text) : void 0;
        }
        if (res.status >= 500) {
          lastErr = new AdGuardUnreachableError(`HTTP ${res.status}`);
          if (attempt === 0) await sleep(this.retryDelayMs);
          continue;
        }
        const errText = await res.text();
        let msg = errText;
        try {
          msg = JSON.parse(errText).message ?? errText;
        } catch {
        }
        throw new AdGuardClientError(res.status, msg);
      } catch (e) {
        if (e instanceof AdGuardClientError) throw e;
        lastErr = new AdGuardUnreachableError(e.message);
        if (attempt === 0) await sleep(this.retryDelayMs);
      }
    }
    throw lastErr ?? new AdGuardUnreachableError("unknown");
  }
};
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// src/security.ts
var SECRETS = /* @__PURE__ */ new Set();
function registerSecret(s) {
  if (!s || s.length === 0) return;
  SECRETS.add(s);
}
var BASE64_TOKEN = /[A-Za-z0-9+/]{12,}={0,2}/g;
function maskBase64Tokens(input) {
  return input.replace(BASE64_TOKEN, (match) => {
    let decoded;
    try {
      decoded = Buffer.from(match, "base64").toString("utf8");
    } catch {
      return match;
    }
    for (const secret of SECRETS) {
      if (decoded.includes(secret)) return "REDACTED";
    }
    return match;
  });
}
function redact(value) {
  if (typeof value === "string") {
    let out = value;
    for (const secret of SECRETS) out = out.split(secret).join("REDACTED");
    out = maskBase64Tokens(out);
    return out;
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redact(v);
    return out;
  }
  return value;
}

// src/tools/adguard_status.ts
import { Type as Type2 } from "@sinclair/typebox";

// src/tools/_util.ts
import { Type } from "@sinclair/typebox";
var InstanceArg = Type.Optional(Type.String({
  description: "Named instance to target (e.g. 'primary', 'secondary'). Default: the configured default instance."
}));
function jsonToolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }]
  };
}
function hhmmToMs(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`schedule time must be HH:MM or milliseconds, got: ${String(value)}`);
    return value;
  }
  if (typeof value !== "string") {
    throw new Error(`schedule time must be HH:MM string or milliseconds number, got: ${typeof value}`);
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!m) throw new Error(`schedule time must be HH:MM or milliseconds, got: ${value}`);
  const h = Number(m[1]);
  const mm = Number(m[2]);
  if (mm > 59) throw new Error(`invalid HH:MM (minutes > 59): ${value}`);
  if (h > 24 || h === 24 && mm > 0) throw new Error(`invalid HH:MM (max 24:00): ${value}`);
  return (h * 60 + mm) * 60 * 1e3;
}

// src/tools/adguard_status.ts
var Schema = Type2.Object({ instance: InstanceArg }, { additionalProperties: false });
function createAdguardStatusTool(getClient) {
  return {
    name: "adguard_status",
    label: "adguard: status",
    description: "Get the AdGuard Home server status (version, protection-enabled state, DNS port, running flag) via GET /control/status.",
    parameters: Schema,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const status = await client.get("/control/status");
      return jsonToolResult(status);
    }
  };
}

// src/tools/adguard_stats.ts
import { Type as Type3 } from "@sinclair/typebox";
var Schema2 = Type3.Object({ instance: InstanceArg }, { additionalProperties: false });
function createAdguardStatsTool(getClient) {
  return {
    name: "adguard_stats",
    label: "adguard: stats",
    description: "Get 24h DNS query statistics (totals, blocked %, top blocked domains, top clients) via GET /control/stats.",
    parameters: Schema2,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const stats = await client.get("/control/stats");
      return jsonToolResult(stats);
    }
  };
}

// src/tools/adguard_query_log.ts
import { Type as Type4 } from "@sinclair/typebox";
var Schema3 = Type4.Object({
  instance: InstanceArg,
  limit: Type4.Optional(Type4.Integer({ minimum: 1, maximum: 500, description: "Max entries to return. Default 50." })),
  client: Type4.Optional(Type4.String({ description: "Filter by client IP or hostname. AGH's querylog supports a single free-text `search` parameter; client/domain are combined (space-joined) when both passed." })),
  domain: Type4.Optional(Type4.String({ description: "Filter by domain. AGH's querylog supports a single free-text `search` parameter; client/domain are combined (space-joined) when both passed." })),
  blocked_only: Type4.Optional(Type4.Boolean({ description: "When true, only return blocked queries (AGH response_status=blocked)." }))
}, { additionalProperties: false });
function createAdguardQueryLogTool(getClient) {
  return {
    name: "adguard_query_log",
    label: "adguard: query log",
    description: "Read recent DNS queries via GET /control/querylog. Filter by client, domain, blocked-only. client + domain are combined into AGH's single `search` param when both passed.",
    parameters: Schema3,
    execute: async (_id, raw) => {
      const args = raw;
      const params = new URLSearchParams();
      params.set("limit", String(args.limit ?? 50));
      if (args.blocked_only) params.set("response_status", "blocked");
      const searchTerms = [];
      if (args.client) searchTerms.push(args.client);
      if (args.domain) searchTerms.push(args.domain);
      if (searchTerms.length > 0) params.set("search", searchTerms.join(" "));
      const client = getClient(args.instance);
      const log = await client.get(`/control/querylog?${params.toString()}`);
      return jsonToolResult(log);
    }
  };
}

// src/tools/adguard_list_filter_lists.ts
import { Type as Type5 } from "@sinclair/typebox";
var Schema4 = Type5.Object({ instance: InstanceArg }, { additionalProperties: false });
function createAdguardListFilterListsTool(getClient) {
  return {
    name: "adguard_list_filter_lists",
    label: "adguard: list filter lists",
    description: "List subscribed filter lists with enabled state and rule counts via GET /control/filtering/status.",
    parameters: Schema4,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const status = await client.get("/control/filtering/status");
      return jsonToolResult(status);
    }
  };
}

// src/tools/adguard_list_user_rules.ts
import { Type as Type6 } from "@sinclair/typebox";
var Schema5 = Type6.Object({ instance: InstanceArg }, { additionalProperties: false });
function createAdguardListUserRulesTool(getClient) {
  return {
    name: "adguard_list_user_rules",
    label: "adguard: list user rules",
    description: "List the custom user-rules block (lines like '@@||t.co^' or '||badsite.com^') via GET /control/filtering/status, returning just the rules array.",
    parameters: Schema5,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const status = await client.get("/control/filtering/status");
      return jsonToolResult({ rules: status.user_rules ?? [] });
    }
  };
}

// src/tools/adguard_list_clients.ts
import { Type as Type7 } from "@sinclair/typebox";
var Schema6 = Type7.Object({ instance: InstanceArg }, { additionalProperties: false });
function createAdguardListClientsTool(getClient) {
  return {
    name: "adguard_list_clients",
    label: "adguard: list clients",
    description: "List configured clients with their per-client blocked services and tags via GET /control/clients.",
    parameters: Schema6,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const out = await client.get("/control/clients");
      return jsonToolResult(out);
    }
  };
}

// src/tools/adguard_list_blocked_services_catalog.ts
import { Type as Type8 } from "@sinclair/typebox";
var Schema7 = Type8.Object({ instance: InstanceArg }, { additionalProperties: false });
function createAdguardListBlockedServicesCatalogTool(getClient) {
  return {
    name: "adguard_list_blocked_services_catalog",
    label: "adguard: blocked services catalog",
    description: "List the services AdGuard Home can block per-client (youtube, tiktok, instagram, etc) via GET /control/blocked_services/services.",
    parameters: Schema7,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const catalog = await client.get("/control/blocked_services/services");
      return jsonToolResult(catalog);
    }
  };
}

// src/tools/adguard_add_user_rule.ts
import { Type as Type9 } from "@sinclair/typebox";

// src/gates.ts
var WriteGateError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "WriteGateError";
  }
};
function assertConfirmedWrite(args, toolName) {
  if (args.confirm !== true) {
    throw new WriteGateError(
      `${toolName} is a write operation. Pass {"confirm": true} to proceed.`
    );
  }
}
function assertDestructive(args, toolName) {
  if (args.confirm !== true || args.destructive !== true) {
    throw new WriteGateError(
      `${toolName} is a destructive operation. Pass {"confirm": true, "destructive": true} to proceed.`
    );
  }
}

// src/tools/adguard_add_user_rule.ts
var Schema8 = Type9.Object({
  instance: InstanceArg,
  rule: Type9.String({ description: "AdGuard rule line, e.g. '@@||t.co^' or '||badsite.com^'." }),
  confirm: Type9.Boolean({ description: "Must be true to write. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME = "adguard_add_user_rule";
function createAdguardAddUserRuleTool(getClient) {
  return {
    name: NAME,
    label: "adguard: add user rule",
    description: "Append a custom rule to the AdGuard user-rules block. Tier-2 write; requires confirm:true.",
    parameters: Schema8,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME);
      const args = raw;
      const client = getClient(args.instance);
      const status = await client.get("/control/filtering/status");
      const existing = status.user_rules ?? [];
      if (existing.includes(args.rule)) {
        return jsonToolResult({ added: null, already_present: true, rules_count: existing.length });
      }
      const next = [...existing, args.rule];
      await client.post("/control/filtering/set_rules", { rules: next });
      return jsonToolResult({ added: args.rule, already_present: false, rules_count: next.length });
    }
  };
}

// src/tools/adguard_remove_user_rule.ts
import { Type as Type10 } from "@sinclair/typebox";
var Schema9 = Type10.Object({
  instance: InstanceArg,
  rule: Type10.String({ description: "Exact-match rule line to remove from user_rules." }),
  confirm: Type10.Boolean({ description: "Must be true to write. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME2 = "adguard_remove_user_rule";
function createAdguardRemoveUserRuleTool(getClient) {
  return {
    name: NAME2,
    label: "adguard: remove user rule",
    description: "Remove an exact-match rule from the AdGuard user-rules block. Tier-2 write; requires confirm:true.",
    parameters: Schema9,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME2);
      const args = raw;
      const client = getClient(args.instance);
      const status = await client.get("/control/filtering/status");
      const existing = status.user_rules ?? [];
      if (!existing.includes(args.rule)) {
        return jsonToolResult({ removed: null, not_found: true, rules_count: existing.length });
      }
      const next = existing.filter((r) => r !== args.rule);
      await client.post("/control/filtering/set_rules", { rules: next });
      return jsonToolResult({ removed: args.rule, not_found: false, rules_count: next.length });
    }
  };
}

// src/tools/adguard_add_filter_list.ts
import { Type as Type11 } from "@sinclair/typebox";
var Schema10 = Type11.Object({
  instance: InstanceArg,
  name: Type11.String({ description: "Display name for the list." }),
  url: Type11.String({ description: "URL of the filter list to subscribe." }),
  whitelist: Type11.Optional(Type11.Boolean({ description: "When true, treat as an allowlist (default false)." })),
  confirm: Type11.Boolean({ description: "Must be true to write. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME3 = "adguard_add_filter_list";
function createAdguardAddFilterListTool(getClient) {
  return {
    name: NAME3,
    label: "adguard: add filter list",
    description: "Subscribe to a new filter list URL via POST /control/filtering/add_url. Tier-2 write; requires confirm:true.",
    parameters: Schema10,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME3);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/filtering/add_url", { name: args.name, url: args.url, whitelist: args.whitelist ?? false });
      return jsonToolResult({ added: { name: args.name, url: args.url } });
    }
  };
}

// src/tools/adguard_remove_filter_list.ts
import { Type as Type12 } from "@sinclair/typebox";
var Schema11 = Type12.Object({
  instance: InstanceArg,
  url: Type12.String({ description: "URL of the filter list to unsubscribe." }),
  whitelist: Type12.Optional(Type12.Boolean({ description: "When true, target the allowlist set (default false)." })),
  confirm: Type12.Boolean({ description: "Must be true to write. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME4 = "adguard_remove_filter_list";
function createAdguardRemoveFilterListTool(getClient) {
  return {
    name: NAME4,
    label: "adguard: remove filter list",
    description: "Unsubscribe a filter list by URL via POST /control/filtering/remove_url. Tier-2 write; requires confirm:true.",
    parameters: Schema11,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME4);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/filtering/remove_url", { url: args.url, whitelist: args.whitelist ?? false });
      return jsonToolResult({ removed: args.url });
    }
  };
}

// src/tools/adguard_toggle_filter_list.ts
import { Type as Type13 } from "@sinclair/typebox";
var Schema12 = Type13.Object({
  instance: InstanceArg,
  url: Type13.String({ description: "URL of the filter list to enable/disable." }),
  enabled: Type13.Boolean({ description: "Target enabled state." }),
  whitelist: Type13.Optional(Type13.Boolean({ description: "When true, target the allowlist set (default false)." })),
  confirm: Type13.Boolean({ description: "Must be true to write. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME5 = "adguard_toggle_filter_list";
function createAdguardToggleFilterListTool(getClient) {
  return {
    name: NAME5,
    label: "adguard: toggle filter list",
    description: "Enable or disable a subscribed filter list by URL via POST /control/filtering/set_url. Tier-2 write; requires confirm:true.",
    parameters: Schema12,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME5);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/filtering/set_url", { url: args.url, whitelist: args.whitelist ?? false, data: { enabled: args.enabled } });
      return jsonToolResult({ url: args.url, enabled: args.enabled });
    }
  };
}

// src/tools/adguard_set_client_blocked_services.ts
import { Type as Type14 } from "@sinclair/typebox";
var Schema13 = Type14.Object({
  instance: InstanceArg,
  name: Type14.String({ description: "Client name as configured in AdGuard." }),
  services: Type14.Array(Type14.String(), { description: "Service ids to block (e.g. ['youtube','tiktok']). Empty array clears." }),
  confirm: Type14.Boolean({ description: "Must be true to write. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME6 = "adguard_set_client_blocked_services";
function createAdguardSetClientBlockedServicesTool(getClient) {
  return {
    name: NAME6,
    label: "adguard: set client blocked services",
    description: "Set the per-client blocked-services list for a named client via POST /control/clients/update. Tier-2 write; requires confirm:true.",
    parameters: Schema13,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME6);
      const args = raw;
      const client = getClient(args.instance);
      const clients = await client.get("/control/clients");
      const existing = (clients.clients ?? []).find((c) => c.name === args.name);
      if (!existing) return jsonToolResult({ client: args.name, not_found: true });
      const updated = { ...existing, blocked_services: args.services };
      await client.post("/control/clients/update", { name: args.name, data: updated });
      return jsonToolResult({ client: args.name, not_found: false, blocked_services: args.services });
    }
  };
}

// src/tools/adguard_replace_user_rules.ts
import { Type as Type15 } from "@sinclair/typebox";
var Schema14 = Type15.Object({
  instance: InstanceArg,
  rules: Type15.Array(Type15.String(), { description: "Complete replacement set of user rules. Overwrites the existing block." }),
  confirm: Type15.Boolean({ description: "Must be true. Tier-3 destructive gate." }),
  destructive: Type15.Boolean({ description: "Must be true. Tier-3 destructive gate (overwrites existing rules)." })
}, { additionalProperties: false });
var NAME7 = "adguard_replace_user_rules";
function createAdguardReplaceUserRulesTool(getClient) {
  return {
    name: NAME7,
    label: "adguard: replace user rules",
    description: "Overwrite the entire user-rules block via POST /control/filtering/set_rules. Destroys any rule not in the new set. Tier-3 destructive; requires confirm:true and destructive:true.",
    parameters: Schema14,
    execute: async (_id, raw) => {
      assertDestructive(raw, NAME7);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/filtering/set_rules", { rules: args.rules });
      return jsonToolResult({ rules_count: args.rules.length });
    }
  };
}

// src/tools/adguard_toggle_protection.ts
import { Type as Type16 } from "@sinclair/typebox";
var Schema15 = Type16.Object({
  instance: InstanceArg,
  enabled: Type16.Boolean({ description: "Target global filtering state (false disables ALL blocking on this instance)." }),
  confirm: Type16.Boolean({ description: "Must be true. Tier-3 destructive gate." }),
  destructive: Type16.Boolean({ description: "Must be true. Tier-3 destructive gate (toggling off removes all blocking)." })
}, { additionalProperties: false });
var NAME8 = "adguard_toggle_protection";
function createAdguardToggleProtectionTool(getClient) {
  return {
    name: NAME8,
    label: "adguard: toggle protection",
    description: "Enable or disable global AdGuard filtering via POST /control/protection. Tier-3 destructive (disabling stops ALL blocking); requires confirm:true and destructive:true.",
    parameters: Schema15,
    execute: async (_id, raw) => {
      assertDestructive(raw, NAME8);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/protection", { enabled: args.enabled });
      return jsonToolResult({ enabled: args.enabled });
    }
  };
}

// src/tools/adguard_check_host.ts
import { Type as Type17 } from "@sinclair/typebox";
var Schema16 = Type17.Object({
  instance: InstanceArg,
  host: Type17.String({ description: "Hostname to test (e.g. 'youtube.com'). The lookup runs through AGH's filter pipeline as if the client queried it." }),
  client: Type17.Optional(Type17.String({ description: "Optional client IP/ClientID/name to simulate the lookup against (per-client rules differ)." })),
  qtype: Type17.Optional(Type17.String({ description: "DNS query type (A, AAAA, HTTPS, MX...). Default: server-side default (A)." }))
}, { additionalProperties: false });
var NAME9 = "adguard_check_host";
function createAdguardCheckHostTool(getClient) {
  return {
    name: NAME9,
    label: "adguard: check host",
    description: "Test what AGH would do with a hostname via GET /control/filtering/check_host. Returns the filter decision, matched rules, CNAME chain, and IPs.",
    parameters: Schema16,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const params = new URLSearchParams({ name: args.host });
      if (args.client) params.set("client", args.client);
      if (args.qtype) params.set("qtype", args.qtype);
      const result = await client.get(`/control/filtering/check_host?${params.toString()}`);
      return jsonToolResult(result);
    }
  };
}

// src/tools/adguard_get_blocked_services.ts
import { Type as Type18 } from "@sinclair/typebox";
var Schema17 = Type18.Object({ instance: InstanceArg }, { additionalProperties: false });
var NAME10 = "adguard_get_blocked_services";
function createAdguardGetBlockedServicesTool(getClient) {
  return {
    name: NAME10,
    label: "adguard: get blocked services",
    description: "Get the GLOBAL blocked-services list and weekly schedule via GET /control/blocked_services/get. Schedule day ranges are milliseconds-from-midnight.",
    parameters: Schema17,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const result = await client.get("/control/blocked_services/get");
      return jsonToolResult(result);
    }
  };
}

// src/tools/adguard_get_dns_config.ts
import { Type as Type19 } from "@sinclair/typebox";
var Schema18 = Type19.Object({ instance: InstanceArg }, { additionalProperties: false });
var NAME11 = "adguard_get_dns_config";
function createAdguardGetDnsConfigTool(getClient) {
  return {
    name: NAME11,
    label: "adguard: get DNS config",
    description: "Get the DNS server config via GET /control/dns_info (upstreams, bootstrap, cache, parallel resolution, blocking mode, etc).",
    parameters: Schema18,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const result = await client.get("/control/dns_info");
      return jsonToolResult(result);
    }
  };
}

// src/tools/adguard_get_safesearch_settings.ts
import { Type as Type20 } from "@sinclair/typebox";
var Schema19 = Type20.Object({ instance: InstanceArg }, { additionalProperties: false });
var NAME12 = "adguard_get_safesearch_settings";
function createAdguardGetSafesearchSettingsTool(getClient) {
  return {
    name: NAME12,
    label: "adguard: get safesearch settings",
    description: "Get SafeSearch enabled state + per-engine flags via GET /control/safesearch/status.",
    parameters: Schema19,
    execute: async (_id, raw) => {
      const args = raw;
      const client = getClient(args.instance);
      const result = await client.get("/control/safesearch/status");
      return jsonToolResult(result);
    }
  };
}

// src/tools/adguard_refresh_filter_lists.ts
import { Type as Type21 } from "@sinclair/typebox";
var Schema20 = Type21.Object({
  instance: InstanceArg,
  whitelist: Type21.Optional(Type21.Boolean({ description: "Refresh allowlist lists instead of blocklist lists. Default: false (refresh blocklists)." })),
  confirm: Type21.Boolean({ description: "Must be true. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME13 = "adguard_refresh_filter_lists";
function createAdguardRefreshFilterListsTool(getClient) {
  return {
    name: NAME13,
    label: "adguard: refresh filter lists",
    description: "Force refresh subscribed filter lists immediately via POST /control/filtering/refresh. Returns the number of lists updated. Tier-2 write; requires confirm:true.",
    parameters: Schema20,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME13);
      const args = raw;
      const client = getClient(args.instance);
      const result = await client.post("/control/filtering/refresh", { whitelist: args.whitelist === true });
      return jsonToolResult(result);
    }
  };
}

// src/tools/adguard_add_client.ts
import { Type as Type22 } from "@sinclair/typebox";
var SafeSearchSchema = Type22.Optional(Type22.Object({
  enabled: Type22.Optional(Type22.Boolean()),
  bing: Type22.Optional(Type22.Boolean()),
  duckduckgo: Type22.Optional(Type22.Boolean()),
  ecosia: Type22.Optional(Type22.Boolean()),
  google: Type22.Optional(Type22.Boolean()),
  pixabay: Type22.Optional(Type22.Boolean()),
  yandex: Type22.Optional(Type22.Boolean()),
  youtube: Type22.Optional(Type22.Boolean())
}, { additionalProperties: false }));
var Schema21 = Type22.Object({
  instance: InstanceArg,
  name: Type22.String({ description: "Client display name (must be unique on this instance)." }),
  ids: Type22.Array(Type22.String(), { minItems: 1, description: "Identifier(s) for this client: IP, MAC, ClientID, or CIDR. At least one required." }),
  use_global_settings: Type22.Optional(Type22.Boolean()),
  filtering_enabled: Type22.Optional(Type22.Boolean()),
  safebrowsing_enabled: Type22.Optional(Type22.Boolean()),
  parental_enabled: Type22.Optional(Type22.Boolean()),
  safe_search: SafeSearchSchema,
  use_global_blocked_services: Type22.Optional(Type22.Boolean()),
  blocked_services: Type22.Optional(Type22.Array(Type22.String())),
  blocked_services_schedule: Type22.Optional(Type22.Object({}, { additionalProperties: true })),
  upstreams: Type22.Optional(Type22.Array(Type22.String())),
  tags: Type22.Optional(Type22.Array(Type22.String())),
  ignore_querylog: Type22.Optional(Type22.Boolean()),
  ignore_statistics: Type22.Optional(Type22.Boolean()),
  upstreams_cache_enabled: Type22.Optional(Type22.Boolean()),
  upstreams_cache_size: Type22.Optional(Type22.Number()),
  confirm: Type22.Boolean({ description: "Must be true. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME14 = "adguard_add_client";
var CLIENT_BODY_FIELDS = [
  "name",
  "ids",
  "use_global_settings",
  "filtering_enabled",
  "safebrowsing_enabled",
  "parental_enabled",
  "safe_search",
  "use_global_blocked_services",
  "blocked_services",
  "blocked_services_schedule",
  "upstreams",
  "tags",
  "ignore_querylog",
  "ignore_statistics",
  "upstreams_cache_enabled",
  "upstreams_cache_size"
];
function createAdguardAddClientTool(getClient) {
  return {
    name: NAME14,
    label: "adguard: add client",
    description: "Register a new named client via POST /control/clients/add. Tier-2 write; requires confirm:true.",
    parameters: Schema21,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME14);
      const body = {};
      for (const k of CLIENT_BODY_FIELDS) {
        if (raw[k] !== void 0) body[k] = raw[k];
      }
      const client = getClient(raw.instance);
      await client.post("/control/clients/add", body);
      return jsonToolResult({ added: true, name: body.name });
    }
  };
}

// src/tools/adguard_update_client.ts
import { Type as Type23 } from "@sinclair/typebox";
var Schema22 = Type23.Object({
  instance: InstanceArg,
  name: Type23.String({ description: "Current name of the client to update (used to find the existing record)." }),
  data: Type23.Object({}, { additionalProperties: true, description: "Full new Client object (AGH replaces the record; this is NOT a partial merge). Include name (new), ids, and any per-client settings to preserve." }),
  confirm: Type23.Boolean({ description: "Must be true. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME15 = "adguard_update_client";
function createAdguardUpdateClientTool(getClient) {
  return {
    name: NAME15,
    label: "adguard: update client",
    description: "Update an existing named client via POST /control/clients/update. Body is nested {name, data} where data replaces the full client record. Tier-2 write; requires confirm:true.",
    parameters: Schema22,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME15);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/clients/update", { name: args.name, data: args.data });
      return jsonToolResult({ updated: true, name: args.name });
    }
  };
}

// src/tools/adguard_set_blocked_services.ts
import { Type as Type24 } from "@sinclair/typebox";
var DayRange = Type24.Object({
  start: Type24.Union([Type24.Number(), Type24.String()], { description: "Milliseconds from midnight (0-86400000) or HH:MM string." }),
  end: Type24.Union([Type24.Number(), Type24.String()], { description: "Milliseconds from midnight (0-86400000) or HH:MM string." })
}, { additionalProperties: false });
var ScheduleSchema = Type24.Optional(Type24.Object({
  time_zone: Type24.Optional(Type24.String()),
  sun: Type24.Optional(DayRange),
  mon: Type24.Optional(DayRange),
  tue: Type24.Optional(DayRange),
  wed: Type24.Optional(DayRange),
  thu: Type24.Optional(DayRange),
  fri: Type24.Optional(DayRange),
  sat: Type24.Optional(DayRange)
}, { additionalProperties: false }));
var Schema23 = Type24.Object({
  instance: InstanceArg,
  ids: Type24.Array(Type24.String(), { description: "Service IDs from the catalog (youtube, instagram, tiktok, ...). Empty array clears global blocks." }),
  schedule: ScheduleSchema,
  confirm: Type24.Boolean({ description: "Must be true. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME16 = "adguard_set_blocked_services";
function normalizeSchedule(schedule) {
  if (!schedule) return void 0;
  const out = {};
  for (const [key, value] of Object.entries(schedule)) {
    if (key === "time_zone") {
      out[key] = value;
      continue;
    }
    if (value && typeof value === "object" && "start" in value && "end" in value) {
      const range = value;
      out[key] = { start: hhmmToMs(range.start), end: hhmmToMs(range.end) };
    } else {
      out[key] = value;
    }
  }
  return out;
}
function createAdguardSetBlockedServicesTool(getClient) {
  return {
    name: NAME16,
    label: "adguard: set blocked services",
    description: "Set the GLOBAL blocked-services list and optional weekly schedule via PUT /control/blocked_services/update. Accepts HH:MM strings or milliseconds for schedule times. Tier-2 write; requires confirm:true.",
    parameters: Schema23,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME16);
      const args = raw;
      const client = getClient(args.instance);
      const body = { ids: args.ids };
      const normalized = normalizeSchedule(args.schedule);
      if (normalized) body.schedule = normalized;
      await client.put("/control/blocked_services/update", body);
      return jsonToolResult({ set: true, count: args.ids.length });
    }
  };
}

// src/tools/adguard_toggle_safesearch.ts
import { Type as Type25 } from "@sinclair/typebox";
var Schema24 = Type25.Object({
  instance: InstanceArg,
  enabled: Type25.Boolean({ description: "Target SafeSearch state globally." }),
  bing: Type25.Optional(Type25.Boolean()),
  duckduckgo: Type25.Optional(Type25.Boolean()),
  ecosia: Type25.Optional(Type25.Boolean()),
  google: Type25.Optional(Type25.Boolean()),
  pixabay: Type25.Optional(Type25.Boolean()),
  yandex: Type25.Optional(Type25.Boolean()),
  youtube: Type25.Optional(Type25.Boolean()),
  confirm: Type25.Boolean({ description: "Must be true. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME17 = "adguard_toggle_safesearch";
function createAdguardToggleSafesearchTool(getClient) {
  return {
    name: NAME17,
    label: "adguard: toggle safesearch",
    description: "Enable or disable SafeSearch globally via PUT /control/safesearch/settings. Per-engine flags optional (default to all engines when enabling). Tier-2 write; requires confirm:true.",
    parameters: Schema24,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME17);
      const args = raw;
      const enabled = args.enabled;
      const engines = ["bing", "duckduckgo", "ecosia", "google", "pixabay", "yandex", "youtube"];
      const body = { enabled };
      for (const e of engines) {
        if (!enabled) body[e] = false;
        else if (args[e] !== void 0) body[e] = args[e];
        else body[e] = true;
      }
      const client = getClient(args.instance);
      await client.put("/control/safesearch/settings", body);
      return jsonToolResult({ set: true, enabled });
    }
  };
}

// src/tools/adguard_toggle_safebrowsing.ts
import { Type as Type26 } from "@sinclair/typebox";
var Schema25 = Type26.Object({
  instance: InstanceArg,
  enabled: Type26.Boolean({ description: "Target SafeBrowsing state." }),
  confirm: Type26.Boolean({ description: "Must be true. Tier-2 safe-write gate." })
}, { additionalProperties: false });
var NAME18 = "adguard_toggle_safebrowsing";
function createAdguardToggleSafebrowsingTool(getClient) {
  return {
    name: NAME18,
    label: "adguard: toggle safebrowsing",
    description: "Enable or disable AGH SafeBrowsing via POST /control/safebrowsing/enable or /disable. Tier-2 write; requires confirm:true.",
    parameters: Schema25,
    execute: async (_id, raw) => {
      assertConfirmedWrite(raw, NAME18);
      const args = raw;
      const client = getClient(args.instance);
      const path = args.enabled ? "/control/safebrowsing/enable" : "/control/safebrowsing/disable";
      await client.post(path, void 0);
      return jsonToolResult({ set: true, enabled: args.enabled });
    }
  };
}

// src/tools/adguard_delete_client.ts
import { Type as Type27 } from "@sinclair/typebox";
var Schema26 = Type27.Object({
  instance: InstanceArg,
  name: Type27.String({ description: "Name of the configured client to remove." }),
  confirm: Type27.Boolean({ description: "Must be true. Tier-3 destructive gate." }),
  destructive: Type27.Boolean({ description: "Must be true. Tier-3 destructive gate (deleting a client drops per-client rules and stats)." })
}, { additionalProperties: false });
var NAME19 = "adguard_delete_client";
function createAdguardDeleteClientTool(getClient) {
  return {
    name: NAME19,
    label: "adguard: delete client",
    description: "Remove a configured named client via POST /control/clients/delete. Tier-3 destructive; per-client rules and per-client filtering settings are lost. Requires confirm:true and destructive:true.",
    parameters: Schema26,
    execute: async (_id, raw) => {
      assertDestructive(raw, NAME19);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/clients/delete", { name: args.name });
      return jsonToolResult({ deleted: true, name: args.name });
    }
  };
}

// src/tools/adguard_clear_query_log.ts
import { Type as Type28 } from "@sinclair/typebox";
var Schema27 = Type28.Object({
  instance: InstanceArg,
  confirm: Type28.Boolean({ description: "Must be true. Tier-3 destructive gate." }),
  destructive: Type28.Boolean({ description: "Must be true. Tier-3 destructive gate (the query log is gone after this)." })
}, { additionalProperties: false });
var NAME20 = "adguard_clear_query_log";
function createAdguardClearQueryLogTool(getClient) {
  return {
    name: NAME20,
    label: "adguard: clear query log",
    description: "Wipe the AGH DNS query log via POST /control/querylog_clear (underscore endpoint). Tier-3 destructive; requires confirm:true and destructive:true.",
    parameters: Schema27,
    execute: async (_id, raw) => {
      assertDestructive(raw, NAME20);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/querylog_clear", void 0);
      return jsonToolResult({ cleared: true });
    }
  };
}

// src/tools/adguard_reset_stats.ts
import { Type as Type29 } from "@sinclair/typebox";
var Schema28 = Type29.Object({
  instance: InstanceArg,
  confirm: Type29.Boolean({ description: "Must be true. Tier-3 destructive gate." }),
  destructive: Type29.Boolean({ description: "Must be true. Tier-3 destructive gate (stats history is zeroed)." })
}, { additionalProperties: false });
var NAME21 = "adguard_reset_stats";
function createAdguardResetStatsTool(getClient) {
  return {
    name: NAME21,
    label: "adguard: reset stats",
    description: "Zero out the AGH stats window via POST /control/stats_reset (underscore endpoint). Tier-3 destructive; requires confirm:true and destructive:true.",
    parameters: Schema28,
    execute: async (_id, raw) => {
      assertDestructive(raw, NAME21);
      const args = raw;
      const client = getClient(args.instance);
      await client.post("/control/stats_reset", void 0);
      return jsonToolResult({ reset: true });
    }
  };
}

// src/tools/index.ts
function buildAllTools(getClient) {
  return [
    // === Lucy-leash trim (2026-05-21): only reads + add_user_rule exposed. ===
    // Bypass-risk and unused tools are commented out below so Lucy can never
    // call them. Unblock is handled by lucy-leash's own code-gated friction,
    // NOT by exposing remove_user_rule here. See ~/lucy/adguard-mcp/README note.

    // Tier 1: reads (kept)
    createAdguardStatusTool(getClient),
    createAdguardStatsTool(getClient),
    createAdguardQueryLogTool(getClient),
    createAdguardListFilterListsTool(getClient),
    createAdguardListUserRulesTool(getClient),
    // createAdguardListClientsTool(getClient),               // unused (multi-client)
    createAdguardListBlockedServicesCatalogTool(getClient),
    createAdguardCheckHostTool(getClient),
    createAdguardGetBlockedServicesTool(getClient),
    createAdguardGetDnsConfigTool(getClient),
    createAdguardGetSafesearchSettingsTool(getClient),
    // Tier 2: safe writes (confirm: true)
    createAdguardAddUserRuleTool(getClient),                  // KEPT: Lucy can add a block
    // createAdguardRemoveUserRuleTool(getClient),            // KILLED: raw unblock = one-sentence bypass
    // createAdguardAddFilterListTool(getClient),             // KILLED: not Lucy's job
    // createAdguardRemoveFilterListTool(getClient),          // KILLED
    // createAdguardToggleFilterListTool(getClient),          // KILLED
    // createAdguardSetClientBlockedServicesTool(getClient),  // KILLED
    // createAdguardRefreshFilterListsTool(getClient),        // KILLED: unused
    // createAdguardAddClientTool(getClient),                 // KILLED: multi-client
    // createAdguardUpdateClientTool(getClient),              // KILLED
    // createAdguardSetBlockedServicesTool(getClient),        // KILLED: could move the YouTube window = bypass
    // createAdguardToggleSafesearchTool(getClient),          // KILLED
    // createAdguardToggleSafebrowsingTool(getClient),        // KILLED
    // Tier 3: destructive — ALL KILLED (bypass / evidence-wipe risks)
    // createAdguardReplaceUserRulesTool(getClient),          // KILLED: wholesale rule overwrite
    // createAdguardToggleProtectionTool(getClient),          // KILLED: disables ALL blocking (worst bypass)
    // createAdguardDeleteClientTool(getClient),              // KILLED
    // createAdguardClearQueryLogTool(getClient),             // KILLED: erases relapse evidence
    // createAdguardResetStatsTool(getClient)                 // KILLED
  ];
}

// index.ts
function withRedactedErrors(tool) {
  const orig = tool.execute.bind(tool);
  return {
    ...tool,
    execute: async (id, args) => {
      try {
        return await orig(id, args);
      } catch (e) {
        const msg = redact(e.message);
        return { content: [{ type: "text", text: JSON.stringify({ error: msg }) }], isError: true };
      }
    }
  };
}
function makeFactory(cfg) {
  for (const inst of Object.values(cfg.instances)) {
    registerSecret(inst.password);
    const basicValue = "Basic " + Buffer2.from(`${inst.username}:${inst.password}`).toString("base64");
    registerSecret(basicValue);
  }
  return (name) => {
    const ic = getInstanceConfig(cfg, name);
    return new AdGuardClient(ic);
  };
}
var index_default = definePluginEntry({
  id: "adguard",
  name: "AdGuard",
  description: "AdGuard Home control: status/stats/query log + user-rule and filter-list management + per-client service blocks. Multi-instance via env. Three-tier write gating.",
  register(api) {
    // Removed `if (api.registrationMode !== "full") return;` — that gate
    // skipped registration in `tool-discovery` mode, which is the mode
    // OpenClaw uses for the agent's per-run tool catalog. With the gate the
    // plugin's tools never reached the agent. Register in any mode that
    // exposes registerTool (full / discovery / tool-discovery).
    const cfg = resolveInstances(process.env);
    const getClient = makeFactory(cfg);
    const register = (t) => api.registerTool(withRedactedErrors(t));
    for (const t of buildAllTools(getClient)) register(t);
  }
});
export {
  index_default as default,
  withRedactedErrors
};
