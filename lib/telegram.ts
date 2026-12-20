// The Telegram Bot API, as much of it as the bot needs.
import { env, redact } from "./env.js";

const API = () => process.env.TELEGRAM_API ?? "https://api.telegram.org";

export interface TgUser {
  id: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}
export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: { file_id: string; file_size?: number; width: number; height: number }[];
  document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
  voice?: { file_id: string; duration: number };
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
}

async function call<T>(method: string, body: unknown): Promise<T> {
  const res = await fetch(`${API()}/bot${env.telegramToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok: boolean; result: T; description?: string };
  if (!data.ok) throw new Error(`telegram ${method}: ${data.description ?? res.status}`);
  return data.result;
}

export const MAX_TEXT = 4096;

/** Cuts text at line breaks or spaces into parts Telegram accepts. */
export function split(text: string, limit = MAX_TEXT): string[] {
  let rest = text.trim();
  const parts: string[] = [];
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

export async function send(chatId: number, text: string): Promise<void> {
  for (const part of split(redact(text))) {
    await call("sendMessage", { chat_id: chatId, text: part, disable_web_page_preview: true });
  }
}

export async function typing(chatId: number): Promise<void> {
  await call("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
}

export async function download(fileId: string, limit = 20 << 20): Promise<{ data: Uint8Array; path: string }> {
  const file = await call<{ file_path: string; file_size?: number }>("getFile", { file_id: fileId });
  if ((file.file_size ?? 0) > limit) throw new Error(`the file is over ${limit >> 20} MB`);
  const res = await fetch(`${API()}/file/bot${env.telegramToken}/${file.file_path}`);
  if (!res.ok) throw new Error(`telegram file download: HTTP ${res.status}`);
  return { data: new Uint8Array(await res.arrayBuffer()), path: file.file_path };
}

export async function sendDocument(chatId: number, name: string, data: Uint8Array, caption?: string): Promise<void> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (caption) form.set("caption", redact(caption).slice(0, 1024));
  form.set("document", new Blob([data as unknown as ArrayBuffer]), name);
  const res = await fetch(`${API()}/bot${env.telegramToken}/sendDocument`, { method: "POST", body: form });
  const out = (await res.json()) as { ok: boolean; description?: string };
  if (!out.ok) throw new Error(`telegram sendDocument: ${out.description}`);
}

export async function setWebhook(url: string, secret: string): Promise<void> {
  await call("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: false });
}

export async function deleteWebhook(): Promise<void> {
  await call("deleteWebhook", { drop_pending_updates: false });
}

/** Long polling (bridge mode): the updates after offset, waiting up to timeout seconds for one. */
export async function getUpdates(offset: number | undefined, timeout: number): Promise<TgUpdate[]> {
  return call<TgUpdate[]>("getUpdates", { ...(offset ? { offset } : {}), timeout, allowed_updates: ["message"] });
}

export const COMMANDS: [string, string][] = [
  ["new", "Start a new conversation"],
  ["stop", "Stop what the agent is doing"],
  ["status", "Agent and sandbox status"],
  ["id", "Your Telegram user id"],
  ["help", "What this bot does"],
];

export async function setCommands(): Promise<void> {
  await call("setMyCommands", { commands: COMMANDS.map(([command, description]) => ({ command, description })) });
}

export async function me(): Promise<TgUser> {
  return call<TgUser>("getMe", {});
}
