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
      /** Injectable for tests. */
      fetchHtml?: (url: string) => Promise<string>;
      renderHtml?: (url: string) => Promise<string>;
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
      default:
        return { ok: false, error: `Unknown tool: ${call.name}` };
    }
  }

  /** Prompt suffix describing the web tools when the connector is on. */
  describeForPrompt(): string {
    return (
      "\n\nYou have LIVE WEB TOOLS (fetch + read real pages on the internet). " +
      "To use one, emit a marker on its own line and STOP — results come back on the next turn:\n" +
      '<<tool:scrape_webpage {"url":"https://example.com"}>> — optional "selector" CSS + "maxChars" (default 10000)\n' +
      '<<tool:scrape_multiple_urls {"urls":["https://a.com","https://b.com"]}>> — up to 5 pages\n' +
      "Never claim you cannot browse the internet or lack web access — use a tool result instead."
    );
  }
}
