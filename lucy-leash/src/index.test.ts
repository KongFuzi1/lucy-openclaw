import { describe, expect, it } from "vitest";
import entry, { classifyBlock, parseUserRules, sanitizeNag, defangForTelegram, extractNote } from "./index.js";

describe("extractNote", () => {
  it("pulls the note from Mika's real phrasing", () => {
    expect(
      extractNote("Hey Lucy! I really need you to remember my japanese lesson that is happening every saturday at 12.00 and lasts 50 minutes, with Alisa"),
    ).toBe("my japanese lesson that is happening every saturday at 12.00 and lasts 50 minutes, with Alisa");
  });
  it("handles 'remember that ...'", () => {
    expect(extractNote("remember that my exam is on Friday")).toBe("my exam is on Friday");
  });
  it("strips trailing politeness", () => {
    expect(extractNote("memorize my dentist is at 3pm please")).toBe("my dentist is at 3pm");
  });
  it("returns null when there's no actual note", () => {
    expect(extractNote("remember")).toBeNull();
  });
});

describe("defangForTelegram", () => {
  it("breaks a domain so Telegram won't link/preview it", () => {
    const out = defangForTelegram("manga-scans.com, what's pulling at it?")!;
    expect(out).toContain("​");
    expect(out.replace(/​/g, "")).toBe("manga-scans.com, what's pulling at it?");
  });
  it("breaks full URLs too", () => {
    expect(defangForTelegram("redirector.googlevideo.com")!.replace(/​/g, "")).toBe("redirector.googlevideo.com");
    expect(defangForTelegram("https://blocked-site.example/x")).toContain("​");
  });
  it("leaves plain words (no dot) untouched", () => {
    expect(defangForTelegram("what's going on with youtube?")).toBe("what's going on with youtube?");
  });
  it("passes null through", () => {
    expect(defangForTelegram(null)).toBeNull();
  });
});

describe("sanitizeNag", () => {
  it("strips a leaked [[tts:...]] directive", () => {
    expect(
      sanitizeNag("[[tts:Lucy needs to sound concerned, gentle, casual]]\nwhat's going on with youtube right now?"),
    ).toBe("what's going on with youtube right now?");
  });
  it("keeps only text after the last <channel|> marker", () => {
    expect(
      sanitizeNag("System: Analyze the prompt\nSystem: Determine tone\n<channel|>got it. let's nail the morning."),
    ).toBe("got it. let's nail the morning.");
  });
  it("drops leaked System:/reasoning lines", () => {
    expect(sanitizeNag("System: thinking...\nhey, manga again?")).toBe("hey, manga again?");
  });
  it("strips wrapping quotes", () => {
    expect(sanitizeNag('"reddit, what\'s up?"')).toBe("reddit, what's up?");
  });
  it("null in, null out", () => {
    expect(sanitizeNag(null)).toBeNull();
    expect(sanitizeNag("   ")).toBeNull();
  });
});

// Mirror a real AdGuard setup: content list id 1779315334, ad/tracker list
// id 1, user rules (id 0) with manga/reddit (content) + DoH (noise) sections,
// and YouTube as a Blocked Service (reason FilteredBlockedService).
const noiseRe = /doh|dns|bypass|telemetry|\bads?\b|track/i;
const userRules = [
  "! manga",
  "||mangadex.org^",
  "||manga-scans.com^",
  "! reddit (web + app)",
  "||reddit.com^",
  "||redd.it^",
  "! block DoH endpoints so browsers can't bypass",
  "||dns.google^",
  "||cloudflare-dns.com^",
];
const meta = {
  contentListIds: new Set<number>([1779315334]),
  userRuleClass: parseUserRules(userRules, noiseRe),
};

const q = (over: any) => ({ time: "", reason: "FilteredBlackList", ...over });

describe("lucy-leash", () => {
  it("exports plugin entry with correct id", () => {
    expect(entry.id).toBe("lucy-leash");
    expect(entry.name).toBe("Lucy Leash");
  });
});

describe("parseUserRules", () => {
  it("classifies by section comment, DoH = silent, rest = content", () => {
    expect(meta.userRuleClass.get("||mangadex.org^")).toBe("content");
    expect(meta.userRuleClass.get("||reddit.com^")).toBe("content");
    expect(meta.userRuleClass.get("||dns.google^")).toBe("silent");
    expect(meta.userRuleClass.get("||cloudflare-dns.com^")).toBe("silent");
  });
});

describe("classifyBlock", () => {
  it("content list (by id) = content", () => {
    expect(
      classifyBlock(q({ rules: [{ filter_list_id: 1779315334, text: "||blocked-site.example^" }] }), meta),
    ).toBe("content");
  });

  it("manga/reddit user rules = content", () => {
    expect(classifyBlock(q({ rules: [{ filter_list_id: 0, text: "||mangadex.org^" }] }), meta)).toBe("content");
    expect(classifyBlock(q({ rules: [{ filter_list_id: 0, text: "||reddit.com^" }] }), meta)).toBe("content");
  });

  it("DoH user rules = silent", () => {
    expect(classifyBlock(q({ rules: [{ filter_list_id: 0, text: "||dns.google^" }] }), meta)).toBe("silent");
  });

  it("general ad/tracker list (id 1) = silent", () => {
    expect(
      classifyBlock(q({ rules: [{ filter_list_id: 1, text: "||app-measurement.com^" }] }), meta),
    ).toBe("silent");
  });

  it("blocked service = service regardless of metadata", () => {
    expect(
      classifyBlock(q({ reason: "FilteredBlockedService", service_name: "youtube", rules: [{ filter_list_id: -2, text: "||youtubei.googleapis.com^" }] }), meta),
    ).toBe("service");
    // even with no metadata loaded yet
    expect(classifyBlock(q({ reason: "FilteredBlockedService", service_name: "youtube" }), null)).toBe("service");
  });

  it("no metadata yet = blacklist hits stay silent (no false nag)", () => {
    expect(classifyBlock(q({ rules: [{ filter_list_id: 1779315334, text: "||blocked-site.example^" }] }), null)).toBe("silent");
  });

  it("unknown user rule (not in any parsed section) = content", () => {
    expect(classifyBlock(q({ rules: [{ filter_list_id: 0, text: "||newsite.example^" }] }), meta)).toBe("content");
  });
});
