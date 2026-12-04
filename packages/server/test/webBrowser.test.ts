import { describe, expect, it } from "vitest";
import { runChat, type CrewEvent } from "../src/orchestrator/orchestrator.js";
import { extractUrls, safeUrl, WebBrowserTools } from "../src/connectors/webBrowser.js";
import type { LLMProvider, TurnOptions } from "../src/providers/types.js";

const PARA = `<p>The quick brown fox jumps over the lazy dog and keeps running through the forest until sunset every day.</p>`;
const PAGE = `<!doctype html><html><head><title>Example News</title></head><body><article><h1>Top story</h1>${PARA.repeat(6)}</article><script>var x=1;</script></body></html>`;

const browser = (html = PAGE, enabled = true, engine: "auto" | "headless" = "auto") =>
  new WebBrowserTools({
    isEnabled: () => enabled,
    engine: () => engine,
    fetchHtml: async () => html,
    renderHtml: async () => "<html><body>rendered</body></html>",
  });

describe("safeUrl (SSRF guard)", () => {
  it("blocks loopback, private ranges and non-http schemes", () => {
    for (const bad of [
      "http://127.0.0.1/x", "http://localhost/", "http://10.0.0.5/", "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data", "http://172.16.0.1/", "http://printer.local/",
      "https://[::1]/", "ftp://example.com/f", "file:///etc/passwd", "not a url",
    ]) {
      expect(safeUrl(bad).error, bad).toBeTruthy();
    }
  });

  it("allows public http(s) URLs", () => {
    expect(safeUrl("https://news.ycombinator.com").url).toContain("news.ycombinator.com");
    expect(safeUrl("http://example.com/a?b=1").error).toBeUndefined();
  });
});

describe("extractUrls", () => {
  it("pulls URLs from free text, strips punctuation, dedupes, caps at 3", () => {
    expect(extractUrls("summarize https://example.com/a, then https://b.org.")).toEqual([
      "https://example.com/a",
      "https://b.org",
    ]);
    const many = extractUrls("a https://1.com https://2.com https://3.com https://4.com");
    expect(many).toHaveLength(3);
    expect(extractUrls("no links here")).toEqual([]);
  });
});

describe("scrape_webpage", () => {
  it("extracts title + clean markdown within the char cap", async () => {
    const r = await browser().scrapeWebpage({ url: "https://example.com" });
    expect(r.ok).toBe(true);
    const page = JSON.parse(r.result!);
    expect(page.url).toBe("https://example.com/");
    expect(page.title).toBe("Example News");
    expect(page.markdownContent).toContain("quick brown fox");
    expect(page.markdownContent).not.toContain("<script");
  });

  it("honors a CSS selector and truncates to maxChars", async () => {
    const r = await browser().scrapeWebpage({ url: "https://example.com", selector: "article", maxChars: 1000 });
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.result!).markdownContent.length).toBeLessThanOrEqual(1025);
    const bad = await browser().scrapeWebpage({ url: "https://example.com", selector: "#nope" });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("matched nothing");
  });

  it("refuses private URLs and respects the connector toggle", async () => {
    expect((await browser().scrapeWebpage({ url: "http://192.168.0.1/" })).ok).toBe(false);
    const off = await browser(PAGE, false).scrapeWebpage({ url: "https://example.com" });
    expect(off.ok).toBe(false);
    expect(off.error).toContain("disabled");
  });

  it("falls back to Chrome render when static fetch yields a JS shell", async () => {
    const t = browser("<html><body></body></html>", true, "auto");
    const r = await t.scrapeWebpage({ url: "https://spa.example.com" });
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.result!).markdownContent).toBe("rendered");
  });
});

describe("scrape_multiple_urls", () => {
  it("scrapes up to 5 URLs concurrently and aggregates pages", async () => {
    const r = await browser().scrapeMultipleUrls({
      urls: ["https://a.com", "https://b.com", "https://c.com", "https://d.com", "https://e.com", "https://f.com"],
    });
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.result!).pages).toHaveLength(5);
  });
});

describe("pre-turn URL prefetch router", () => {
  it("scrapes prompt URLs in Node and injects <webpage> content before the turn", async () => {
    const scraped: string[] = [];
    const seen: string[] = [];
    const provider: LLMProvider = {
      id: "local",
      label: "Fake",
      modelName: "fake",
      isReady: () => true,
      readyHint: () => undefined,
      generateTurn: async (o: TurnOptions) => {
        seen.push(o.messages.at(-1)!.content);
        return "ANSWER";
      },
    };
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "summarize https://example.com please",
      mode: "qa",
      history: [],
      provider,
      emit: (e) => events.push(e),
      recordMessage: () => undefined,
      web: {
        scrape: async (url) => {
          scraped.push(url);
          return { ok: true, result: JSON.stringify({ url, title: "T", markdownContent: "REAL PAGE TEXT" }) };
        },
      },
    });
    expect(scraped).toEqual(["https://example.com"]);
    expect(seen[0]).toContain("<webpage");
    expect(seen[0]).toContain("REAL PAGE TEXT");
    expect(events.some((e) => e.type === "run:status" && e.label.includes("Used Web Browser"))).toBe(true);
  });

  it("does not scrape when the connector is off (no web option)", async () => {
    const seen: string[] = [];
    const provider: LLMProvider = {
      id: "local",
      label: "Fake",
      modelName: "fake",
      isReady: () => true,
      readyHint: () => undefined,
      generateTurn: async (o: TurnOptions) => {
        seen.push(o.messages.at(-1)!.content);
        return "ANSWER";
      },
    };
    await runChat({
      sessionId: "s1",
      prompt: "summarize https://example.com",
      mode: "qa",
      history: [],
      provider,
      emit: () => undefined,
      recordMessage: () => undefined,
    });
    expect(seen[0]).not.toContain("<webpage");
  });
});
