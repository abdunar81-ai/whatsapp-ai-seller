import type { Express, Request, Response } from "express";
import {
  canReadAttachment,
  mediaPlaceholder,
  type ConnectionStatus,
  type MessageHandler,
  type WhatsAppClient,
  type WhatsAppStatus,
} from "./types.js";

// WAHA should answer within seconds; a hung request must not block a chat forever.
const WAHA_TIMEOUT_MS = 30_000;

// WhatsApp shows some first messages (mostly from people who tapped an ad) only on the phone. Linked devices
// get an empty envelope, which WAHA reports only as a raw engine event. WAHA asks the phone for the text, which
// sometimes comes within seconds; if it doesn't, the customer is answered without it.
const HIDDEN_WAIT_MS = 15_000;
const HIDDEN_TEXT = "📵 (сообщение из рекламы: видно только в WhatsApp на телефоне)";

interface RawMessage {
  key?: { id?: string; remoteJid?: string; fromMe?: boolean };
  pushName?: string;
  messageStubParameters?: string[];
}

/**
 * Talks to a WAHA container (https://waha.devlike.pro). WAHA holds the
 * WhatsApp session and POSTs "message" events to /webhooks/waha
 * (WHATSAPP_HOOK_URL in docker-compose.yml).
 */
export class WahaClient implements WhatsAppClient {
  /** Hidden messages (by WhatsApp message id) whose text may still arrive. */
  private hidden = new Map<string, NodeJS.Timeout>();

  constructor(
    private app: Express,
    private baseUrl: string,
    private apiKey: string,
    private session: string,
  ) {}

  async start(onMessage: MessageHandler): Promise<void> {
    this.app.post("/webhooks/waha", (req: Request, res: Response) => {
      // Ack immediately; WAHA retries slow webhooks.
      res.sendStatus(200);
      const { event, payload } = req.body ?? {};
      if (!payload) return;
      if (event === "engine.event") {
        if (payload.event === "messages.upsert") this.waitForHidden(payload.data?.messages ?? [], onMessage);
        return;
      }
      // "message" brings customers' messages; "message.any" also brings the store's own ones
      // (a manager answering from the phone), which are the only ones taken from it.
      if (event === "message" ? payload.fromMe : event !== "message.any" || !payload.fromMe) return;
      const chatId: string = payload.fromMe ? payload.to : payload.from;
      if (!chatId || chatId.endsWith("@g.us") || chatId.endsWith("@broadcast") || chatId.endsWith("@newsletter")) return;
      this.stopWaiting(String(payload.id ?? "").split("_")[2] ?? ""); // "false_<chat>_<message id>"
      const caption: string = payload.body ?? "";
      const media = payload.media as { url?: string; mimetype?: string; error?: unknown } | undefined | null;
      const mimetype = media?.mimetype;
      const isAudio = Boolean(payload.hasMedia && mimetype?.startsWith("audio/"));
      const readable = Boolean(payload.hasMedia && media?.url && canReadAttachment(mimetype));
      if (!caption && !payload.hasMedia) return; // reactions, locations, etc.
      // Photos the AI can read keep their caption; other media is noted so the bot still answers.
      const text = isAudio
        ? ""
        : payload.hasMedia && (!readable || payload.fromMe)
          ? [mediaPlaceholder(mimetype), caption].filter(Boolean).join(" ")
          : caption;
      onMessage({
        chatId,
        text,
        fromMe: Boolean(payload.fromMe),
        senderName: payload._data?.notifyName ?? payload._data?.pushName,
        voice: isAudio && !payload.fromMe ? () => this.download(media!) : undefined,
        attachment: readable && !payload.fromMe ? () => this.download(media!) : undefined,
      }).catch((err) => console.error("[waha] handler error", err));
    });
    console.log(`[waha] webhook ready at /webhooks/waha (session "${this.session}")`);
  }

  private waitForHidden(messages: RawMessage[], onMessage: MessageHandler): void {
    for (const { key, pushName, messageStubParameters } of messages) {
      if (messageStubParameters?.[0] !== "Message absent from node" || !key?.id || key.fromMe) continue;
      const chatId = key.remoteJid?.replace("@s.whatsapp.net", "@c.us") ?? "";
      if (!/@(lid|c\.us)$/.test(chatId)) continue; // groups, statuses, channels
      const id = key.id;
      this.stopWaiting(id);
      this.hidden.set(
        id,
        setTimeout(() => {
          this.hidden.delete(id);
          console.log(`[waha] ${chatId}: a message only the phone can show`);
          onMessage({ chatId, text: HIDDEN_TEXT, senderName: pushName }).catch((err) =>
            console.error("[waha] handler error", err),
          );
        }, HIDDEN_WAIT_MS),
      );
    }
  }

  private stopWaiting(id: string): void {
    clearTimeout(this.hidden.get(id));
    this.hidden.delete(id);
  }

  /** Fetch a media file WAHA saved; its URL may name WAHA's own host, so use ours. */
  private async download(media: { url?: string; mimetype?: string; error?: unknown }) {
    if (!media.url) throw new Error(`WAHA did not provide the file: ${JSON.stringify(media.error ?? "no url")}`);
    const u = new URL(media.url);
    const res = await fetch(`${this.baseUrl}${u.pathname}${u.search}`, {
      headers: this.apiKey ? { "X-Api-Key": this.apiKey } : {},
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`WAHA file download failed: ${res.status}`);
    return { data: Buffer.from(await res.arrayBuffer()), mimetype: media.mimetype ?? "application/octet-stream" };
  }

  async ownChatId(): Promise<string | undefined> {
    const s = await this.getStatus();
    return s.status === "CONNECTED" && s.me?.id ? s.me.id : undefined;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<globalThis.Response> {
    return fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(this.apiKey ? { "X-Api-Key": this.apiKey } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(WAHA_TIMEOUT_MS),
    });
  }

  private async post(path: string, body?: unknown): Promise<unknown> {
    const res = await this.call("POST", path, body);
    if (!res.ok) throw new Error(`WAHA ${path} failed: ${res.status} ${await res.text()}`);
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    await this.post("/api/sendText", { session: this.session, chatId, text });
  }

  async sendFile(chatId: string, file: { data: Buffer; mimetype: string; filename: string }, caption?: string): Promise<void> {
    const image = file.mimetype.startsWith("image/");
    await this.post(image ? "/api/sendImage" : "/api/sendFile", {
      session: this.session,
      chatId,
      caption: caption || undefined,
      file: { mimetype: file.mimetype, filename: file.filename, data: file.data.toString("base64") },
    });
  }

  async setTyping(chatId: string, typing: boolean): Promise<void> {
    await this.post(typing ? "/api/startTyping" : "/api/stopTyping", {
      session: this.session,
      chatId,
    }).catch(() => {});
  }

  phoneToChatId(phone: string): string {
    return `${phone.replace(/\D/g, "")}@c.us`;
  }

  async getStatus(): Promise<WhatsAppStatus> {
    let res: globalThis.Response;
    try {
      res = await this.call("GET", `/api/sessions/${this.session}`);
    } catch (err) {
      return { status: "FAILED", detail: `WAHA unreachable: ${(err as Error).message}` };
    }
    if (res.status === 404) return { status: "STOPPED", detail: "Session not created yet" };
    if (!res.ok) return { status: "FAILED", detail: `WAHA ${res.status}` };
    const s = (await res.json()) as { status: string; me?: { id?: string; pushName?: string } };
    const map: Record<string, ConnectionStatus> = {
      WORKING: "CONNECTED",
      SCAN_QR_CODE: "SCAN_QR_CODE",
      STARTING: "STARTING",
      STOPPED: "STOPPED",
      FAILED: "FAILED",
    };
    return { status: map[s.status] ?? "UNKNOWN", me: s.me ?? undefined, detail: s.status };
  }

  async connect(): Promise<void> {
    const res = await this.call("GET", `/api/sessions/${this.session}`);
    if (res.status === 404) {
      await this.post("/api/sessions", { name: this.session, start: true });
      return;
    }
    const { status } = (await res.json()) as { status: string };
    if (status === "STOPPED" || status === "FAILED") {
      await this.post(`/api/sessions/${this.session}/start`);
    }
  }

  async getQr(): Promise<string | undefined> {
    const res = await this.call("GET", `/api/${this.session}/auth/qr?format=image`);
    if (!res.ok) return undefined;
    const type = res.headers.get("content-type") ?? "";
    if (type.startsWith("image/")) {
      const b64 = Buffer.from(await res.arrayBuffer()).toString("base64");
      return `data:${type};base64,${b64}`;
    }
    const json = (await res.json()) as { mimetype?: string; data?: string };
    return json.data ? `data:${json.mimetype ?? "image/png"};base64,${json.data}` : undefined;
  }

  async requestPairingCode(phone: string): Promise<string> {
    const json = (await this.post(`/api/${this.session}/auth/request-code`, {
      phoneNumber: phone.replace(/\D/g, ""),
    })) as { code?: string };
    if (!json?.code) throw new Error("WAHA did not return a code");
    return json.code;
  }

  async logout(): Promise<void> {
    await this.post(`/api/sessions/${this.session}/logout`);
  }

  async restart(): Promise<void> {
    await this.post(`/api/sessions/${this.session}/restart`);
  }
}
