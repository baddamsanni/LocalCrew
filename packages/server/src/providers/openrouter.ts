import { CLOUD_SERVICES, type CloudService } from "../config.js";
import type { ChatMessage } from "../engine.js";
import type { TurnFinishMeta } from "../stopWatchdog.js";
import type { LLMProvider, TurnOptions } from "./types.js";

interface OpenRouterConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  service?: CloudService;
}

/** Provider for OpenRouter or any OpenAI-compatible chat-completions endpoint. */
export class OpenRouterProvider implements LLMProvider {
  readonly id = "openrouter" as const;

  constructor(
    private cfg: OpenRouterConfig,
    private settings: () => { maxTokens?: number; temperature?: number } = () => ({}),
  ) {}

  get label(): string {
    return CLOUD_SERVICES[this.cfg.service ?? "openrouter"]?.label ?? "OpenRouter";
  }

  get modelName(): string {
    return this.cfg.model;
  }

  isReady(): boolean {
    return this.cfg.apiKey.trim().length > 0;
  }

  readyHint(): string | undefined {
    return this.isReady() ? undefined : "Add an API key in Settings.";
  }

  async generateTurn(opts: TurnOptions): Promise<string> {
    const { apiKey, model, baseUrl } = this.cfg;
    if (!apiKey) throw new Error("OpenRouter API key is not set (Settings → API key)");
    try {
      return await this.run(opts);
    } catch (e) {
      // Stop button / client disconnect during a non-streamed request.
      if (opts.signal?.aborted) {
        opts.onFinish?.({ finish: "abort" });
        return "";
      }
      const msg = e instanceof Error ? e.message : String(e);
      const statusM = msg.match(/HTTP (\d{3})/);
      if (!/OpenRouter HTTP|finish/i.test(msg) || statusM) {
        opts.onFinish?.({
          finish: "error",
          errorMessage: msg,
          httpStatus: statusM ? Number(statusM[1]) : undefined,
        });
      }
      throw e;
    }
  }

  private async run(opts: TurnOptions): Promise<string> {
    const { apiKey, model, baseUrl } = this.cfg;

    const messages: ChatMessage[] = [{ role: "system", content: opts.systemPrompt }, ...opts.messages];
    const body: Record<string, unknown> = {
      model,
      messages,
      stream: Boolean(opts.onToken),
    };
    const s = this.settings();
    const maxTokens = s.maxTokens ?? opts.maxTokens;
    const temperature = s.temperature ?? opts.temperature;
    if (maxTokens) body.max_tokens = maxTokens;
    if (temperature !== undefined) body.temperature = temperature;
    if (opts.jsonSchema) {
      body.response_format = {
        type: "json_schema",
        json_schema: { name: "agent_output", strict: true, schema: opts.jsonSchema },
      };
    }

    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        "http-referer": "https://localcrew.local",
        "x-title": "localcrew",
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`OpenRouter HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    return opts.onToken ? this.readStream(res, opts.onToken, opts.signal, opts.onThink, opts.onFinish) : this.readOnce(res, opts.onFinish);
  }

  private async readOnce(res: Response, onFinish?: (m: TurnFinishMeta) => void): Promise<string> {
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string }; finish_reason?: string | null }>;
      usage?: { completion_tokens?: number };
      error?: { message?: string };
    };
    if (data.error?.message) throw new Error(`OpenRouter: ${data.error.message}`);
    const fr = data.choices?.[0]?.finish_reason;
    onFinish?.({
      finish: fr === "length" ? "length" : fr === "stop" ? "stop" : fr === "tool_calls" ? "tool_calls" : fr === "content_filter" ? "content_filter" : "unknown",
      completionTokens: data.usage?.completion_tokens,
    });
    return data.choices?.[0]?.message?.content ?? "";
  }

  /** Parses an OpenAI-style `data: {...}\n\n` SSE stream of delta chunks. */
  private async readStream(
    res: Response,
    onToken: (t: string) => void,
    signal?: AbortSignal,
    onThink?: (t: string) => void,
    onFinish?: (m: TurnFinishMeta) => void,
  ): Promise<string> {
    if (!res.body) throw new Error("Empty response body");
    const decoder = new TextDecoder();
    let buffer = "";
    let out = "";
    let finishReason: string | null | undefined;
    let completionTokens: number | undefined;

    const report = () => {
      onFinish?.({
        finish:
          finishReason === "length"
            ? "length"
            : finishReason === "stop"
              ? "stop"
              : finishReason === "tool_calls"
                ? "tool_calls"
                : finishReason === "content_filter"
                  ? "content_filter"
                  : "unknown",
        completionTokens,
      });
    };

    const handleLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") return;
      try {
        const evt = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string; reasoning?: string; reasoning_content?: string }; finish_reason?: string | null }>;
          usage?: { completion_tokens?: number };
          error?: { message?: string };
        };
        if (evt.choices?.[0]?.finish_reason !== undefined) finishReason = evt.choices[0].finish_reason;
        if (evt.usage?.completion_tokens) completionTokens = evt.usage.completion_tokens;
        if (evt.error?.message) throw new Error(`OpenRouter: ${evt.error.message}`);
        const d = evt.choices?.[0]?.delta;
        const reasoning = d?.reasoning ?? d?.reasoning_content;
        if (reasoning) onThink?.(reasoning);
        if (d?.content) {
          out += d.content;
          onToken(d.content);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("OpenRouter:")) throw err;
        // Ignore malformed keep-alive/comment chunks.
      }
    };

    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) !== -1) {
          handleLine(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 1);
        }
      }
    } catch (e) {
      // Stop button / client disconnect — keep the partial completion.
      if (signal?.aborted) {
        onFinish?.({ finish: "abort" });
        return out;
      }
      throw e;
    }
    if (buffer.trim()) handleLine(buffer);
    report();
    return out;
  }
}
