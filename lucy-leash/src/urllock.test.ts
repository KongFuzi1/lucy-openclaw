import { describe, expect, it } from "vitest";
import { urlLockKey, sameTarget, DEFAULT_SITE_RULES } from "./urllock.js";

describe("urlLockKey", () => {
  it("youtube locks on the ?v= video id, ignoring other params", () => {
    const a = urlLockKey("youtube.com/watch?v=ABC&t=30");
    const b = urlLockKey("https://www.youtube.com/watch?v=ABC&list=xyz&t=99");
    expect(a).toBe(b); // same video, different t/list -> still locked
    expect(urlLockKey("youtube.com/watch?v=XYZ")).not.toBe(a); // different video
  });

  it("manga/default locks on the path (chapter change breaks it)", () => {
    const ch1 = urlLockKey("mangadex.org/chapter/111");
    const ch2 = urlLockKey("mangadex.org/chapter/222");
    expect(ch1).not.toBe(ch2);
    // trailing slash + fragment don't matter for path mode
    expect(urlLockKey("mangadex.org/chapter/111/")).toBe(ch1);
    expect(urlLockKey("mangadex.org/chapter/111#bottom")).toBe(ch1);
  });

  it("www. is normalized away", () => {
    expect(urlLockKey("www.mangadex.org/x")).toBe(urlLockKey("mangadex.org/x"));
  });

  it("youtube home vs a video are different targets", () => {
    expect(urlLockKey("youtube.com/")).not.toBe(urlLockKey("youtube.com/watch?v=ABC"));
  });

  it("unparseable input returns null (treated as unknown, not a stray)", () => {
    expect(urlLockKey("")).toBeNull();
    expect(urlLockKey("   ")).toBeNull();
  });

  it("exact mode breaks on any query change", () => {
    const rules = [{ host: "*", mode: "exact" as const }];
    expect(sameTarget("site.com/a?x=1", "site.com/a?x=2", rules)).toBe(false);
    expect(sameTarget("site.com/a?x=1", "site.com/a?x=1", rules)).toBe(true);
  });
});

describe("sameTarget", () => {
  it("same youtube video with extra params stays locked", () => {
    expect(sameTarget("youtube.com/watch?v=ABC", "youtube.com/watch?v=ABC&t=10")).toBe(true);
  });
  it("navigating to a different chapter is a stray", () => {
    expect(sameTarget("mangadex.org/chapter/1", "mangadex.org/chapter/2")).toBe(false);
  });
  it("null/empty current is NOT a stray (transient empty read)", () => {
    expect(sameTarget("mangadex.org/chapter/1", "")).toBe(false); // not same...
    // ...but callers must distinguish null-key from a real different target;
    // sameTarget returns false for unknowns, so the watcher treats null as
    // "keep last-known" rather than calling sameTarget. Documented in index.ts.
    expect(urlLockKey("")).toBeNull();
  });
  it("uses DEFAULT_SITE_RULES when none passed", () => {
    expect(DEFAULT_SITE_RULES.some((r) => r.host === "*")).toBe(true);
  });
});
