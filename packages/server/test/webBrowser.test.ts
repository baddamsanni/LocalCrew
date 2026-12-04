import { describe, expect, it } from "vitest";
import { extractTicker, runChat, type CrewEvent } from "../src/orchestrator/orchestrator.js";
import { cleanSearchQuery, extractUrls, parseDdgResults, safeUrl, WebBrowserTools } from "../src/connectors/webBrowser.js";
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

const DDG_FIXTURE = `<html><body>
<div class="result">
  <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ffinance.example.com%2Fnvda">NVIDIA Corp (NVDA) Stock Price</a>
  <a class="result__snippet">NVDA closed at $182.44 on December 3, 2026, up 1.2%.</a>
</div>
<div class="result">
  <a class="result__a" href="https://news.example.com/nvda-earnings">NVIDIA earnings coverage</a>
  <a class="result__snippet">Latest headlines and analysis for NVDA.</a>
</div>
<div class="result">
  <a class="result__a" href="javascript:void(0)">bad link</a>
  <a class="result__snippet">should be skipped</a>
</div>
</body></html>`;

describe("parseDdgResults", () => {
  it("extracts organic hits, unwraps /l/?uddg= redirects, skips junk", () => {
    const hits = parseDdgResults(DDG_FIXTURE);
    expect(hits).toHaveLength(2);
    expect(hits[0]).toEqual({
      title: "NVIDIA Corp (NVDA) Stock Price",
      url: "https://finance.example.com/nvda",
      snippet: "NVDA closed at $182.44 on December 3, 2026, up 1.2%.",
    });
    expect(hits[1].url).toBe("https://news.example.com/nvda-earnings");
  });
});

describe("web_search", () => {
  it("returns top hits as capped JSON via the DDG path", async () => {
    const b = new WebBrowserTools({ isEnabled: () => true, fetchHtml: async () => DDG_FIXTURE });
    const r = await b.webSearch({ query: "nvda stock price" });
    expect(r.ok).toBe(true);
    const parsed = JSON.parse(r.result!) as { query: string; results: unknown[] };
    expect(parsed.query).toBe("nvda stock price");
    expect(parsed.results).toHaveLength(2);
    expect(r.result!.length).toBeLessThanOrEqual(6500);
  });

  it("uses the Brave API path when a key is configured", async () => {
    const b = new WebBrowserTools({
      isEnabled: () => true,
      searchApiKey: () => "brave-key",
      fetchJson: async () => ({ web: { results: [{ title: "T", url: "https://x.com", description: "snip" }] } }),
    });
    const r = await b.webSearch({ query: "q" });
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.result!).results[0].url).toBe("https://x.com");
  });

  it("respects the connector gate and errors on empty result sets", async () => {
    const off = new WebBrowserTools({ isEnabled: () => false, fetchHtml: async () => DDG_FIXTURE });
    expect((await off.webSearch({ query: "x" })).ok).toBe(false);
    const none = new WebBrowserTools({ isEnabled: () => true, fetchHtml: async () => "<html><body></body></html>" });
    const r = await none.webSearch({ query: "x" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/no results/i);
  });
});

describe("pre-turn live-info router", () => {
  it("runs web_search for time-sensitive prompts and injects <search-results>", async () => {
    const queries: string[] = [];
    const seen: string[] = [];
    const sysPrompts: string[] = [];
    const provider: LLMProvider = {
      id: "local",
      label: "Fake",
      modelName: "fake",
      isReady: () => true,
      readyHint: () => undefined,
      generateTurn: async (o: TurnOptions) => {
        seen.push(o.messages.at(-1)!.content);
        sysPrompts.push(o.systemPrompt);
        return "ANSWER";
      },
    };
    const events: CrewEvent[] = [];
    await runChat({
      sessionId: "s1",
      prompt: "whats the stock price of NVDA today",
      mode: "qa",
      history: [],
      provider,
      emit: (e) => events.push(e),
      recordMessage: () => undefined,
      web: {
        scrape: async () => ({ ok: false, error: "unused" }),
        search: async (q) => {
          queries.push(q);
          return { ok: true, result: JSON.stringify({ results: [{ title: "T", url: "https://x.com", snippet: "NVDA $182.44" }] }) };
        },
      },
    });
    expect(queries).toEqual(["stock price NVDA today"]);
    expect(seen[0]).toContain("<search-results");
    expect(seen[0]).toContain("NVDA $182.44");
    expect(events.some((e) => e.type === "run:status" && e.label.includes("Searching the web"))).toBe(true);
    // Real date + live-data rule in every system prompt.
    expect(sysPrompts[0]).toMatch(/Current date: \w+day, \w+ \d+, \d{4}/);
    expect(sysPrompts[0]).toMatch(/Never guess or fabricate/);
  });

  it("does not search for timeless prompts, and warns of disabled web when off", async () => {
    let searches = 0;
    const sysPrompts: string[] = [];
    const provider: LLMProvider = {
      id: "local",
      label: "Fake",
      modelName: "fake",
      isReady: () => true,
      readyHint: () => undefined,
      generateTurn: async (o: TurnOptions) => {
        sysPrompts.push(o.systemPrompt);
        return "ANSWER";
      },
    };
    await runChat({
      sessionId: "s1",
      prompt: "whats the stock price of NVDA today",
      mode: "qa",
      history: [],
      provider,
      emit: () => undefined,
      recordMessage: () => undefined,
      web: {
        scrape: async () => ({ ok: false, error: "unused" }),
        search: async () => ((searches = 1), { ok: true, result: "{}" }),
      },
    });
    // timeless prompt → no prefetch
    await runChat({
      sessionId: "s2",
      prompt: "explain recursion simply",
      mode: "qa",
      history: [],
      provider,
      emit: () => undefined,
      recordMessage: () => undefined,
      web: {
        scrape: async () => ({ ok: false, error: "unused" }),
        search: async () => ((searches = 1), { ok: true, result: "{}" }),
      },
    });
    // web OFF (no web option) → honesty rule about disabled live access
    await runChat({
      sessionId: "s3",
      prompt: "whats the weather today",
      mode: "qa",
      history: [],
      provider,
      emit: () => undefined,
      recordMessage: () => undefined,
    });
    expect(searches).toBe(1); // only the time-sensitive prompt searched
    expect(sysPrompts.at(-1)).toMatch(/live web access is currently disabled/);
  });
});

describe("cleanSearchQuery", () => {
  it("strips chat filler that hijacks keyword search", () => {
    expect(cleanSearchQuery("whats the stock price of NVDA")).toBe("stock price NVDA");
    expect(cleanSearchQuery("can you tell me the weather in Paris today?")).toBe("weather in Paris today");
    expect(cleanSearchQuery("i need todays NVDA")).toBe("todays NVDA");
  });

  it("keeps already-clean queries and falls back on over-stripping", () => {
    expect(cleanSearchQuery("NVDA stock price today")).toBe("NVDA stock price today");
    expect(cleanSearchQuery("ok")).toBe("ok");
  });
});

describe("extractTicker", () => {
  it("pulls tickers from stock phrasing, ignores non-stock text", () => {
    expect(extractTicker("whats the stock price of NVDA")).toBe("NVDA");
    expect(extractTicker("NVDA stock price today")).toBe("NVDA");
    expect(extractTicker("$TSLA right now")).toBe("TSLA");
    expect(extractTicker("whats the weather today")).toBeUndefined();
  });
});
