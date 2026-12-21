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
  audio?: { file_id: string; file_name?: string; duration?: number };
  video?: { file_id: string; file_name?: string; duration?: number };
  video_note?: { file_id: string; duration?: number };
  animation?: { file_id: string; file_name?: string };
  sticker?: { file_id: string; emoji?: string };
  date?: number;
  reply_to_message?: TgMessage;
}
export type TgReaction = { type: "emoji"; emoji: string } | { type: "custom_emoji"; custom_emoji_id: string } | { type: "paid" };
/** Someone changed their reaction on a message (old_reaction → new_reaction). */
export interface TgReactionUpdate {
  chat: { id: number; type: string };
  message_id: number;
  user?: TgUser;
  date?: number;
  old_reaction: TgReaction[];
  new_reaction: TgReaction[];
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  message_reaction?: TgReactionUpdate;
}

/** The updates bridge mode reads: messages, their edits and reactions to messages. */
export const BRIDGE_UPDATES = ["message", "edited_message", "message_reaction"];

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

export async function send(chatId: number, text: string, replyTo?: number): Promise<void> {
  let first = true;
  for (const part of split(redact(text))) {
    const reply = first && replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {};
    await call("sendMessage", { chat_id: chatId, text: part, disable_web_page_preview: true, ...reply });
    first = false;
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

async function upload(method: string, field: string, chatId: number, name: string, data: Uint8Array, caption?: string): Promise<void> {
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (caption) form.set("caption", redact(caption).slice(0, 1024));
  form.set(field, new Blob([data as unknown as ArrayBuffer]), name);
  const res = await fetch(`${API()}/bot${env.telegramToken}/${method}`, { method: "POST", body: form });
  const out = (await res.json()) as { ok: boolean; description?: string };
  if (!out.ok) throw new Error(`telegram ${method}: ${out.description}`);
}

export async function sendDocument(chatId: number, name: string, data: Uint8Array, caption?: string): Promise<void> {
  await upload("sendDocument", "document", chatId, name, data, caption);
}

/** How a file is best shown in the chat: a photo, a playable video or animation, or a plain document. */
export function mediaKind(name: string, size: number): "photo" | "video" | "animation" | "document" {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if (["png", "jpg", "jpeg", "webp"].includes(ext) && size <= 10 << 20) return "photo";
  if (ext === "mp4" || ext === "mov") return "video";
  if (ext === "gif") return "animation";
  return "document";
}

/**
 * Sends a file the way Telegram shows it best (images inline, videos playable),
 * falling back to a document when Telegram refuses the media form.
 */
export async function sendFile(chatId: number, name: string, data: Uint8Array, caption?: string, asDocument = false): Promise<void> {
  const kind = asDocument ? "document" : mediaKind(name, data.length);
  if (kind === "document") return sendDocument(chatId, name, data, caption);
  const method = { photo: "sendPhoto", video: "sendVideo", animation: "sendAnimation" }[kind];
  try {
    await upload(method, kind, chatId, name, data, caption);
  } catch {
    await sendDocument(chatId, name, data, caption);
  }
}

/** A reaction on a message, e.g. 👀 to say "seen, working on it". */
export async function react(chatId: number, messageId: number, emoji: string): Promise<void> {
  await call("setMessageReaction", { chat_id: chatId, message_id: messageId, reaction: emoji ? [{ type: "emoji", emoji }] : [] });
}

export async function setWebhook(url: string, secret: string): Promise<void> {
  await call("setWebhook", { url, secret_token: secret, allowed_updates: ["message"], drop_pending_updates: false });
}

export async function deleteWebhook(): Promise<void> {
  await call("deleteWebhook", { drop_pending_updates: false });
}

/** Long polling (bridge mode): the updates after offset, waiting up to timeout seconds for one. */
export async function getUpdates(offset: number | undefined, timeout: number): Promise<TgUpdate[]> {
  return call<TgUpdate[]>("getUpdates", { ...(offset ? { offset } : {}), timeout, allowed_updates: BRIDGE_UPDATES });
}

/** Commands the bot understands when typed (no "/" menu, see clearCommandMenu). */
export const COMMANDS: [string, string][] = [
  ["new", "Start a new conversation"],
  ["stop", "Stop what the agent is doing"],
  ["status", "Agent and sandbox status"],
  ["id", "Your Telegram user id"],
  ["help", "What this bot does"],
];

/**
 * Removes the bot's "/" command menu (the user doesn't want it). The commands in [COMMANDS]
 * still work when typed.
 */
export async function clearCommandMenu(): Promise<void> {
  await call("deleteMyCommands", {});
}

export async function me(): Promise<TgUser> {
  return call<TgUser>("getMe", {});
}
