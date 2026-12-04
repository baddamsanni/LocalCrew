import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";
import type { ToolCall, ToolResult } from "./localMac.js";

const DEFAULT_MAX_CHARS = 10_000; // ~2,500 tokens — safe for 8K+ contexts
const MULTI_PAGE_CHARS = 4_000;
const MAX_MULTI_URLS = 5;
const FETCH_TIMEOUT_MS = 15_000;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** True when `hostname` is a loopback/private/link-local address — SSRF block. */
function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 127 ||
    a === 10 ||
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** Validate and normalize a http(s) URL, rejecting private/SSRF targets. */
export function safeUrl(raw: string): { url?: string; error?: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: `Invalid URL: ${raw}` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { error: `Only http:// and https:// URLs can be scraped (${u.protocol}//…)` };
  }
  if (isPrivateHost(u.hostname)) {
    return { error: `Blocked private/local address for safety: ${u.hostname}` };
  }
  return { url: u.toString() };
}

/** Extract the first few http(s) URLs from free text (for the pre-turn router). */
export function extractUrls(text: string, max = 3): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, "");
    if (!out.includes(url)) out.push(url);
    if (out.length >= max) break;
  }
  return out;
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
turndown.remove(["script", "style", "nav", "footer", "form", "iframe", "noscript"]);

const DDG_HTML_URL = "https://html.duckduckgo.com/html/";
const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const SEARCH_MAX_CHARS = 6_000; // ~1,500 tokens
const SEARCH_MAX_RESULTS = 5;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

const BING_SEARCH_URL = "https://www.bing.com/search";

/**
 * Distill a chatty user prompt into search-engine terms — chat prefixes like
 * "whats", "can you tell me", "i need" dominate keyword search and must go.
 */
export function cleanSearchQuery(prompt: string): string {
  let q = prompt.trim().replace(/[?!.]+$/, "");
  const prefix =
    /^(please\s+)?(hey\s+|hi\s+)?(can you|could you|would you|will you|do you know|tell me|show me|give me|i need|i want|check|find out|look up|search for|search|get me|get|fetch|what'?s|what is|whats|who'?s|how'?s|how much|how many|any idea)\s+/i;
  while (prefix.test(q)) q = q.replace(prefix, ""); // "can you tell me" → collapse each chunk
  q = q.replace(/\b(the|an?|of|for|me|my|is|are|was|to|at|on|please|thanks)\b/gi, " ");
  q = q.replace(/\s{2,}/g, " ").trim();
  return q.length >= 3 ? q : prompt.trim();
}

/** Unwrap bing.com/ck/a redirect links (real target lives in the u= param). */
function unwrapBingUrl(raw: string): string {
  try {
    const u = new URL(raw, BING_SEARCH_URL);
    const target = u.searchParams.get("u");
    if (!target) return raw;
    // Format: "a1" prefix + base64url-encoded real URL.
    const b64 = target.startsWith("a1") ? target.slice(2) : target;
    const decoded = Buffer.from(b64.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return decoded.startsWith("http") ? decoded : raw;
  } catch {
    return raw;
  }
}

/** Parse Bing's HTML results page into clean organic hits. */
export function parseBingResults(html: string, max = SEARCH_MAX_RESULTS): SearchHit[] {
  const doc = new JSDOM(html).window.document;
  const hits: SearchHit[] = [];
  for (const li of doc.querySelectorAll("li.b_algo")) {
    const a = li.querySelector("h2 a");
    if (!a) continue;
    const url = unwrapBingUrl(a.getAttribute("href") ?? "");
    if (!/^https?:\/\//.test(url)) continue;
    hits.push({
      title: a.textContent?.trim() ?? "",
      url,
      snippet:
        li.querySelector(".b_caption p")?.textContent?.trim() ??
        li.querySelector("p")?.textContent?.trim() ??
        "",
    });
    if (hits.length >= max) break;
  }
  return hits;
}

/** Parse DuckDuckGo's plain-HTML results page into clean organic hits. */
export function parseDdgResults(html: string, max = SEARCH_MAX_RESULTS): SearchHit[] {
  const doc = new JSDOM(html).window.document;
  const hits: SearchHit[] = [];
  for (const row of doc.querySelectorAll(".result")) {
    const a = row.querySelector(".result__a");
    if (!a) continue;
    let url = a.getAttribute("href") ?? "";
    try {
      const u = new URL(url, "https://duckduckgo.com");
      const uddg = u.searchParams.get("uddg");
      if (uddg) url = uddg; // DDG redirect wrapper → real target
    } catch {
      /* keep raw href */
    }
    if (!/^https?:\/\//.test(url)) continue;
    hits.push({
      title: a.textContent?.trim() ?? "",
      url,
      snippet: row.querySelector(".result__snippet")?.textContent?.trim() ?? "",
    });
    if (hits.length >= max) break;
  }
  return hits;
}

/** Readability + CSS-selector extraction → clean markdown. */
function extractMarkdown(html: string, url: string, selector?: string) {
  const dom = new JSDOM(html, { url });
  const doc = dom.window.document;
  let title = doc.querySelector("title")?.textContent?.trim() ?? "";
  let contentHtml: string | null = null;
  if (selector) {
    contentHtml = doc.querySelector(selector)?.innerHTML ?? null;
    if (contentHtml === null) return { error: `Selector matched nothing: ${selector}` };
  } else {
    const article = new Readability(doc).parse();
    if (article?.content) {
      contentHtml = article.content;
      title = article.title || title;
    } else {
      contentHtml = doc.body?.innerHTML ?? "";
    }
  }
  const markdown = turndown.turndown(contentHtml ?? "").replace(/\n{3,}/g, "\n\n").trim();
  return { title, markdown };
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  const type = res.headers.get("content-type") ?? "";
  if (type && !/html|xml|text\//i.test(type)) throw new Error(`Not an HTML page (content-type: ${type})`);
  return res.text();
}

/** Render a page in system Chrome via playwright-core (no bundled browsers). */
async function renderWithChrome(url: string): Promise<string> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({ userAgent: UA });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: FETCH_TIMEOUT_MS * 2 });
    await page.waitForTimeout(1200); // let client-side JS settle
    return await page.content();
  } finally {
    await browser.close();
  }
}

export type BrowserEngine = "auto" | "headless";

/**
 * Live web-reading tools for any brain (local GGUF or cloud). Unlike Local
 * Mac, nothing here touches private files — the only gate is the user's
 * connector toggle. Every page is reduced to clean markdown under a hard
 * char budget so a scrape can never blow the context window.
 */
export class WebBrowserTools {
  constructor(
    private opts: {
      isEnabled: () => boolean;
      engine?: () => BrowserEngine;
      /** Optional Brave Search API key — without it, DDG HTML is used. */
      searchApiKey?: () => string | undefined;
      /** Injectable for tests. */
      fetchHtml?: (url: string) => Promise<string>;
      renderHtml?: (url: string) => Promise<string>;
      fetchJson?: (url: string, headers?: Record<string, string>) => Promise<unknown>;
    },
  ) {}

  private gate(): string | undefined {
    return this.opts.isEnabled() ? undefined : "Web Browser connector is disabled — enable it in Connectors.";
  }

  async scrapeWebpage(args: { url: string; selector?: string; maxChars?: number }): Promise<ToolResult> {
    const gate = this.gate();
    if (gate) return { ok: false, error: gate };
    const safe = safeUrl(String(args.url ?? ""));
    if (safe.error) return { ok: false, error: safe.error };
    const url = safe.url!;
    const maxChars = Math.min(Math.max(args.maxChars ?? DEFAULT_MAX_CHARS, 1000), 20_000);
    const doFetch = this.opts.fetchHtml ?? fetchHtml;
    const doRender = this.opts.renderHtml ?? renderWithChrome;
    const engine = this.opts.engine?.() ?? "auto";

    try {
      let html: string;
      if (engine === "headless") {
        html = await doRender(url);
      } else {
        html = await doFetch(url);
        // Static fetch returned a JS shell (SPA) — fall back to Chrome render.
        const probe = extractMarkdown(html, url, args.selector);
        if ("error" in probe) return { ok: false, error: probe.error };
        if (probe.markdown.length < 200) {
          try {
            html = await doRender(url);
          } catch {
            // keep the thin static extract rather than failing outright
          }
        }
      }
      const out = extractMarkdown(html, url, args.selector);
      if ("error" in out) return { ok: false, error: out.error };
      const md = out.markdown.slice(0, maxChars);
      const trunc = out.markdown.length > maxChars ? `\n\n…[truncated at ${maxChars} chars]` : "";
      return {
        ok: true,
        result: JSON.stringify(
          {
            url,
            title: out.title,
            chars: md.length,
            truncated: out.markdown.length > maxChars,
            markdownContent: md + trunc,
          },
          null,
          1,
        ),
      };
    } catch (e) {
      return { ok: false, error: `Scrape failed for ${url}: ${e instanceof Error ? e.message : e}` };
    }
  }

  async scrapeMultipleUrls(args: { urls: string[] }): Promise<ToolResult> {
    const gate = this.gate();
    if (gate) return { ok: false, error: gate };
    const urls = (Array.isArray(args.urls) ? args.urls : []).map(String).slice(0, MAX_MULTI_URLS);
    if (urls.length === 0) return { ok: false, error: "urls must be a non-empty array (max 5)" };
    const pages = await Promise.all(
      urls.map(async (url) => {
        const r = await this.scrapeWebpage({ url, maxChars: MULTI_PAGE_CHARS });
        if (!r.ok) return { url, error: r.error };
        try {
          const parsed = JSON.parse(r.result!) as { title: string; markdownContent: string };
          return { url, title: parsed.title, markdownContent: parsed.markdownContent };
        } catch {
          return { url, markdownContent: r.result };
        }
      }),
    );
    return { ok: true, result: JSON.stringify({ pages }, null, 1) };
  }

  /**
   * Zero-config live web search. Brave API when `searchApiKey` is set,
   * otherwise DuckDuckGo's plain-HTML endpoint — top organic hits only.
   */
  async webSearch(args: { query: string }): Promise<ToolResult> {
    const gate = this.gate();
    if (gate) return { ok: false, error: gate };
    const raw = String(args.query ?? "").trim();
    const query = cleanSearchQuery(raw);
    if (!query) return { ok: false, error: "query is required" };
    const apiKey = this.opts.searchApiKey?.()?.trim();
    try {
      let hits: SearchHit[];
      if (apiKey) {
        const doJson =
          this.opts.fetchJson ??
          (async (url: string, headers?: Record<string, string>) => {
            const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
            if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
            return res.json();
          });
        const data = (await doJson(
          `${BRAVE_SEARCH_URL}?q=${encodeURIComponent(query)}&count=${SEARCH_MAX_RESULTS}`,
          { "x-subscription-token": apiKey, accept: "application/json" },
        )) as { web?: { results?: Array<{ title: string; url: string; description?: string }> } };
        hits = (data.web?.results ?? [])
          .slice(0, SEARCH_MAX_RESULTS)
          .map((r) => ({ title: r.title, url: r.url, snippet: r.description ?? "" }));
      } else {
        const doFetch = this.opts.fetchHtml ?? fetchHtml;
        // Bing first (reliable HTML results), DDG as fallback — both are
        // zero-key endpoints that occasionally bot-challenge requests.
        hits = parseBingResults(
          await doFetch(`${BING_SEARCH_URL}?q=${encodeURIComponent(query)}&setlang=en`),
        );
        if (hits.length === 0) {
          hits = parseDdgResults(await doFetch(`${DDG_HTML_URL}?q=${encodeURIComponent(query)}`));
        }
      }
      if (hits.length === 0) return { ok: false, error: `No results for "${query}"` };
      let out = JSON.stringify({ query, results: hits }, null, 1);
      if (out.length > SEARCH_MAX_CHARS) {
        while (hits.length > 1 && out.length > SEARCH_MAX_CHARS) {
          hits.pop();
          out = JSON.stringify({ query, results: hits }, null, 1);
        }
        out = out.slice(0, SEARCH_MAX_CHARS);
      }
      return { ok: true, result: out };
    } catch (e) {
      return { ok: false, error: `Search failed for "${query}": ${e instanceof Error ? e.message : e}` };
    }
  }

  /**
   * Live quote via Yahoo's unofficial chart JSON — zero-key, real figures.
   * Returns symbol/name/price/currency/prev-close, or an error for junk input.
   */
  async stockQuote(args: { symbol: string }): Promise<ToolResult> {
    const gate = this.gate();
    if (gate) return { ok: false, error: gate };
    const symbol = String(args.symbol ?? "").toUpperCase().replace(/[^A-Z0-9.\-]/g, "");
    if (!symbol) return { ok: false, error: "symbol is required" };
    const doJson =
      this.opts.fetchJson ??
      (async (url: string) => {
        const res = await fetch(url, {
          headers: { "user-agent": UA, accept: "application/json" },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      });
    try {
      const data = (await doJson(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`,
      )) as {
        chart?: {
          result?: Array<{
            meta?: {
              symbol?: string;
              shortName?: string;
              regularMarketPrice?: number;
              chartPreviousClose?: number;
              currency?: string;
              exchangeName?: string;
              regularMarketTime?: number;
            };
          }>;
          error?: { description?: string };
        };
      };
      const meta = data.chart?.result?.[0]?.meta;
      if (!meta?.regularMarketPrice) {
        return { ok: false, error: `No live quote for "${symbol}" (${data.chart?.error?.description ?? "unknown symbol"})` };
      }
      const prev = meta.chartPreviousClose ?? 0;
      const changePct = prev > 0 ? ((meta.regularMarketPrice - prev) / prev) * 100 : 0;
      const currency = meta.currency ?? "USD";
      // Lead with a plain-text headline — small models latch onto it far
      // better than JSON fields buried below.
      const dir = changePct >= 0 ? "up" : "down";
      const headline =
        `CURRENT PRICE (state this first): ${meta.shortName ?? symbol} (${meta.symbol ?? symbol}) ` +
        `is ${meta.regularMarketPrice} ${currency} — ${dir} ${Math.abs(changePct).toFixed(2)}% vs previous close ${prev}. ` +
        `Source: Yahoo Finance, ${meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : "now"}.`;
      return {
        ok: true,
        result:
          `${headline}\n\n` +
          JSON.stringify(
            {
              symbol: meta.symbol ?? symbol,
              name: meta.shortName ?? symbol,
              price: meta.regularMarketPrice,
              currency,
              previousClose: prev,
              changePercent: Number(changePct.toFixed(2)),
              exchange: meta.exchangeName ?? "",
              quoteTime: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : undefined,
              source: "Yahoo Finance",
            },
            null,
            1,
          ),
      };
    } catch (e) {
      return { ok: false, error: `Quote failed for ${symbol}: ${e instanceof Error ? e.message : e}` };
    }
  }

  /** Dispatch one parsed tool call. */
  async execute(call: ToolCall): Promise<ToolResult> {
    switch (call.name) {
      case "scrape_webpage":
        return this.scrapeWebpage({
          url: String(call.args.url ?? ""),
          selector: call.args.selector ? String(call.args.selector) : undefined,
          maxChars: typeof call.args.maxChars === "number" ? call.args.maxChars : undefined,
        });
      case "scrape_multiple_urls":
        return this.scrapeMultipleUrls({ urls: Array.isArray(call.args.urls) ? (call.args.urls as string[]) : [] });
      case "web_search":
        return this.webSearch({ query: String(call.args.query ?? "") });
      case "stock_quote":
        return this.stockQuote({ symbol: String(call.args.symbol ?? "") });
      default:
        return { ok: false, error: `Unknown tool: ${call.name}` };
    }
  }

  /** Prompt suffix describing the web tools when the connector is on. */
  describeForPrompt(): string {
    return (
      "\n\nYou have LIVE WEB TOOLS (fetch + read real pages on the internet). " +
      "To use one, emit a marker on its own line and STOP — results come back on the next turn:\n" +
      '<<tool:web_search {"query":"search terms"}>> — live search, top organic hits\n' +
      '<<tool:stock_quote {"symbol":"NVDA"}>> — live stock/crypto-style quote\n' +
      '<<tool:scrape_webpage {"url":"https://example.com"}>> — optional "selector" CSS + "maxChars" (default 10000)\n' +
      '<<tool:scrape_multiple_urls {"urls":["https://a.com","https://b.com"]}>> — up to 5 pages\n' +
      "Never claim you cannot browse the internet or lack web access — use a tool result instead."
    );
  }
}
