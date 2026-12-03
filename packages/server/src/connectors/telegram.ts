import fs from "node:fs";
import path from "node:path";

export interface TelegramConfig {
  enabled: boolean;
  botToken: string;
  allowedChatId?: number;
  lastUpdateId?: number;
}

interface TgMessage {
  message_id: number;
  chat: { id: number };
  text?: string;
}

interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

const API = (token: string, method: string) => `https://api.telegram.org/bot${token}/${method}`;
const CHUNK = 4000; // Telegram's 4096-char message cap, with headroom

/**
 * Telegram Bot API bridge via long-polling — no webhooks, no ngrok, no open
 * ports. Pairing: first /start gets a 6-digit code (shown in the web UI);
 * sending that code to the bot pairs the chat id.
 */
export class TelegramBridge {
  private running = false;
  private abort?: AbortController;
  private pairingCode?: string;

  constructor(
    private deps: {
      getConfig: () => TelegramConfig;
      /** Persist pairing + polling offset. */
      updateConfig: (patch: Partial<TelegramConfig>) => void;
      /** Process a prompt from the paired chat; returns reply text. */
      onPrompt: (chatId: number, text: string) => Promise<string>;
      /** Surface pairing/state changes to the UI (SSE). */
      onState?: () => void;
      log?: (msg: string) => void;
    },
  ) {}

  get isRunning(): boolean {
    return this.running;
  }

  get pendingPairingCode(): string | undefined {
    return this.pairingCode;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.abort = new AbortController();
    this.deps.onState?.();
    void this.pollLoop().catch((e) => this.log(`telegram poll loop crashed: ${e}`));
  }

  stop(): void {
    this.running = false;
    this.pairingCode = undefined;
    this.abort?.abort();
    this.abort = undefined;
    this.deps.onState?.();
  }

  /** Re-poll config each cycle so token/enabled edits apply without a restart. */
  private async pollLoop(): Promise<void> {
    while (this.running) {
      const cfg = this.deps.getConfig();
      if (!cfg.botToken) {
        await sleep(1500);
        continue;
      }
      try {
        const updates = await this.api<TgUpdate[]>(cfg.botToken, "getUpdates", {
          offset: cfg.lastUpdateId ?? 0,
          timeout: 25,
          allowed_updates: ["message"],
        });
        for (const u of updates) {
          this.deps.updateConfig({ lastUpdateId: u.update_id + 1 });
          await this.handleUpdate(u).catch((e) => this.log(`update ${u.update_id}: ${e}`));
        }
      } catch (e) {
        if (!this.running) break;
        this.log(`getUpdates failed: ${e instanceof Error ? e.message : e}`);
        await sleep(3000);
      }
    }
  }

  private async handleUpdate(u: TgUpdate): Promise<void> {
    const msg = u.message;
    if (!msg?.text) return;
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    const allowed = this.deps.getConfig().allowedChatId;

    if (allowed === undefined) {
      // Pairing flow.
      if (text === "/start" || /^\/start\b/.test(text)) {
        this.pairingCode = String(100000 + Math.floor(Math.random() * 900000));
        this.deps.onState?.();
        await this.sendMessage(
          chatId,
          `localcrew pairing: enter code ${this.pairingCode} in the Connectors panel to link this chat.`,
        );
        return;
      }
      if (this.pairingCode && text === this.pairingCode) {
        this.deps.updateConfig({ allowedChatId: chatId });
        this.pairingCode = undefined;
        this.deps.onState?.();
        await this.sendMessage(chatId, "Paired! You can now chat with your local crew from here.");
        return;
      }
      await this.sendMessage(chatId, "Send /start to begin pairing with your localcrew instance.");
      return;
    }
    if (chatId !== allowed) return; // silently ignore other users

    await this.api(this.deps.getConfig().botToken, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(
      () => undefined,
    );
    const reply = await this.deps.onPrompt(chatId, text);
    if (reply) await this.sendMessage(chatId, reply);
  }

  private async api<T>(token: string, method: string, body?: Record<string, unknown>): Promise<T> {
    const res = await fetch(API(token, method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      signal: this.abort?.signal ?? AbortSignal.timeout(35000),
    });
    const data = (await res.json()) as { ok: boolean; result: T; description?: string };
    if (!data.ok) throw new Error(`Telegram ${method}: ${data.description ?? res.status}`);
    return data.result;
  }

  /** Send text, split at Telegram's length cap. */
  async sendMessage(chatId: number, text: string): Promise<void> {
    const token = this.deps.getConfig().botToken;
    if (!token) return;
    for (let i = 0; i < text.length; i += CHUNK) {
      await this.api(token, "sendMessage", { chat_id: chatId, text: text.slice(i, i + CHUNK) });
    }
  }

  /** Deliver a local file to the paired chat (multipart upload). */
  async sendDocument(chatId: number, filePath: string, caption?: string): Promise<void> {
    const token = this.deps.getConfig().botToken;
    const allowed = this.deps.getConfig().allowedChatId;
    if (!token) throw new Error("Telegram is not connected");
    if (allowed !== undefined && chatId !== allowed) throw new Error("Chat is not paired");
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (caption) form.set("caption", caption.slice(0, 1000));
    form.set("document", new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
    const res = await fetch(API(token, "sendDocument"), { method: "POST", body: form });
    const data = (await res.json()) as { ok: boolean; description?: string };
    if (!data.ok) throw new Error(`Telegram sendDocument: ${data.description ?? res.status}`);
  }

  private log(msg: string): void {
    this.deps.log?.(msg);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
