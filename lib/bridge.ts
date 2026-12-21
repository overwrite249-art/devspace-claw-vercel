// Bridge mode: no model of its own. The agent connected to /api/mcp (Claude,
// ChatGPT, Cursor...) is the brain; this deployment is its Telegram line and
// its sandbox. Telegram itself keeps the messages: the bot has no webhook in
// this mode, and /api/mcp fetches them with getUpdates, so nothing else (no
// Redis) is needed. They ride on the agent's next tool answer, or it asks for
// them with telegram_read; it answers with telegram_send.
import { env } from "./env.js";
import { HOME, vercelBox } from "./sandbox.js";
import { kv } from "./kv.js";
import { mongoCollection } from "./memory.js";
import * as tg from "./telegram.js";
import type { ToolResult } from "./tools.js";

export interface BridgeMessage {
  chatId: number;
  messageId: number;
  from: string;
  text: string;
  at: string;
}

/** Bridge mode, unless AGENT_MODE says otherwise: on whenever no model is configured. */
export function bridgeMode(): boolean {
  const m = (process.env.AGENT_MODE ?? "").trim().toLowerCase();
  if (m === "bridge") return true;
  if (m === "claw" || m === "agent") return false;
  return !env.apiKey && !env.baseUrl;
}

/** The chat that wrote last, for telegram_send without chat_id (per function instance). */
let lastChat: number | undefined;
/** The last message read, for telegram_react without message_id. */
let lastMessage: { chatId: number; messageId: number } | undefined;

type Attachment = { file_id: string; file_name?: string };

/** The file a message carries, with a sensible name: documents, photos, voice, audio, video, round videos, GIFs. */
export function attachment(m: tg.TgMessage): Attachment | undefined {
  const id = m.message_id;
  if (m.document) return m.document;
  if (m.photo?.length) return { file_id: m.photo[m.photo.length - 1].file_id, file_name: `photo-${id}.jpg` };
  if (m.voice) return { file_id: m.voice.file_id, file_name: `voice-${id}.ogg` };
  if (m.audio) return { file_id: m.audio.file_id, file_name: m.audio.file_name || `audio-${id}.mp3` };
  if (m.video) return { file_id: m.video.file_id, file_name: m.video.file_name || `video-${id}.mp4` };
  if (m.video_note) return { file_id: m.video_note.file_id, file_name: `videonote-${id}.mp4` };
  if (m.animation) return { file_id: m.animation.file_id, file_name: m.animation.file_name || `animation-${id}.mp4` };
  return undefined;
}

/** What a replied-to message said, so "do this to that" keeps its "that". */
export function replyContext(m: tg.TgMessage): string {
  const r = m.reply_to_message;
  if (!r) return "";
  const said = (r.text ?? r.caption ?? "").trim().replace(/\s+/g, " ");
  const what = said ? `"${said.length > 300 ? said.slice(0, 299) + "…" : said}"` : attachment(r) ? "a file" : "a message";
  return `(replying to ${r.from?.is_bot ? "your message" : "their message"} ${what})`;
}

let lastTyping = 0;
/** Shows "typing…" in the chat while the agent works (at most every 4 s per instance). */
export async function nudgeTyping(now = Date.now()): Promise<void> {
  if (!bridgeMode() || !env.telegramToken || now - lastTyping < 4000) return;
  const chatId = lastChat ?? env.allowedUsers[0];
  if (!chatId) return;
  lastTyping = now;
  await tg.typing(chatId);
}

/** The message text, plus a note about the file it carried (saved to the sandbox's inbox). */
export async function withFile(m: tg.TgMessage, text: string, save = (p: string, d: Uint8Array) => vercelBox().writeFile(p, d)): Promise<string> {
  const notes: string[] = [];
  if (m.sticker) notes.push(`[The user sent a sticker${m.sticker.emoji ? " " + m.sticker.emoji : ""}.]`);
  const file = attachment(m);
  if (file) {
    try {
      const { data, path } = await tg.download(file.file_id);
      const name = (file.file_name || path.split("/").pop() || `file-${m.message_id}`).replace(/[^\w.\-]+/g, "_");
      const target = `${HOME}/inbox/${name}`;
      await save(target, data);
      notes.push(`[The user sent a file, saved as ${target} (${data.length} bytes).]`);
    } catch (e) {
      notes.push(`[The user sent a file that could not be saved: ${e instanceof Error ? e.message : e}]`);
    }
  }
  return [replyContext(m), text, ...notes].filter(Boolean).join("\n");
}

const HELP =
  "Hi! I'm the Telegram line of your agent. What you write here reaches the AI agent connected to this bot over MCP (Claude, ChatGPT, Cursor...), and it answers here when it's running.\n\n/status shows the bridge, /id your user id.";

/** Answers a command itself; true when the message was one. */
async function command(m: tg.TgMessage, text: string): Promise<boolean> {
  const c = /^\/([a-z]+)(@\w+)?\b/i.exec(text)?.[1]?.toLowerCase();
  const chatId = m.chat.id;
  switch (c) {
    case "start":
    case "help":
      await tg.send(chatId, HELP);
      return true;
    case "id":
      await tg.send(chatId, `Your Telegram user id is ${m.from!.id}; this chat is ${chatId}.`);
      return true;
    case "status":
      await tg.send(chatId, "Bridge mode: your MCP agent is the brain. It just read this, so it is connected right now.");
      return true;
    case "new":
    case "stop":
      await tg.send(chatId, "Bridge mode keeps no conversation here: tell your agent directly.");
      return true;
  }
  return false;
}

/**
 * Takes the bot's waiting messages from Telegram (each is returned once),
 * waiting up to waitSeconds for one. Commands and strangers are answered here.
 */
let menuCleared = false;

export async function take(waitSeconds = 0): Promise<BridgeMessage[]> {
  if (!env.telegramToken) return [];
  // Once per instance: drop the "/" command menu (also done by /api/setup), so it goes away
  // after a deploy without opening /api/setup again.
  if (!menuCleared) {
    menuCleared = true;
    await tg.clearCommandMenu().catch(() => {});
  }
  const updates = await tg.getUpdates(undefined, Math.min(Math.max(Math.floor(waitSeconds), 0), 50));
  if (!updates.length) return [];
  // Confirm them, so Telegram doesn't hand them out again.
  await tg.getUpdates(updates[updates.length - 1].update_id + 1, 0).catch(() => {});
  const out: BridgeMessage[] = [];
  for (const u of updates) {
    if (u.message_reaction) {
      const r = reaction(u.message_reaction);
      if (r) {
        lastChat = r.chatId;
        out.push(r);
      }
      continue;
    }
    const edited = !u.message && !!u.edited_message;
    const m = u.message ?? u.edited_message;
    if (!m?.from || m.from.is_bot) continue;
    if (!env.allowedUsers.includes(m.from.id)) {
      await tg.send(m.chat.id, `This bot is private. Your Telegram user id is ${m.from.id}.`).catch(() => {});
      continue;
    }
    const text = (m.text ?? m.caption ?? "").trim();
    if (!edited && (await command(m, text).catch(() => false))) continue;
    let body = edited ? [replyContext(m), text].filter(Boolean).join("\n") : await withFile(m, text);
    if (!body || body === replyContext(m)) continue;
    if (edited) body = `(edited msg ${m.message_id}, now says) ${body}`;
    const from = m.from.username ? "@" + m.from.username : m.from.first_name || String(m.from.id);
    lastChat = m.chat.id;
    lastMessage = { chatId: m.chat.id, messageId: m.message_id };
    out.push({ chatId: m.chat.id, messageId: m.message_id, from, text: body, at: new Date((m.date ?? Date.now() / 1000) * 1000).toISOString() });
  }
  if (out.length) {
    await tg.typing(out[out.length - 1].chatId).catch(() => {});
    await logRecent(out).catch(() => {});
  }
  return out;
}

const emojis = (list: tg.TgReaction[]) => list.map((r) => (r.type === "emoji" ? r.emoji : r.type === "custom_emoji" ? "(custom emoji)" : "⭐")).join("");

/** A reaction the user put on (or took off) a message, as a message for the agent. */
export function reaction(r: tg.TgReactionUpdate): BridgeMessage | undefined {
  const user = r.user;
  if (!user || user.is_bot || !env.allowedUsers.includes(user.id)) return undefined;
  const added = emojis(r.new_reaction);
  const removed = emojis(r.old_reaction);
  const text = added ? `[reacted ${added} to msg ${r.message_id}]` : removed ? `[removed their ${removed} reaction from msg ${r.message_id}]` : "";
  if (!text) return undefined;
  const from = user.username ? "@" + user.username : user.first_name || String(user.id);
  return { chatId: r.chat.id, messageId: r.message_id, from, text, at: new Date((r.date ?? Date.now() / 1000) * 1000).toISOString() };
}

// The last messages read, so one cut off in a long tool answer can be read again (telegram_read recent: N).
const RECENT_KEY = "bridge:recent";
const RECENT_MAX = 50;

type RecentDoc = { _id: string; list: BridgeMessage[] };

/** MongoDB when the memory database is there (it outlives function instances), else the key-value store. */
async function recentStore() {
  return process.env.MONGODB_URI ? mongoCollection<RecentDoc>("bridge").catch(() => null) : null;
}

async function logRecent(msgs: BridgeMessage[]): Promise<void> {
  const c = await recentStore();
  if (c) {
    await c.updateOne({ _id: RECENT_KEY }, { $push: { list: { $each: msgs, $slice: -RECENT_MAX } } }, { upsert: true });
    return;
  }
  const prev = await readRecent(RECENT_MAX);
  await kv.set(RECENT_KEY, JSON.stringify([...prev, ...msgs].slice(-RECENT_MAX)), 7 * 24 * 3600);
}

export async function readRecent(n: number): Promise<BridgeMessage[]> {
  const take = Math.max(1, Math.min(n, RECENT_MAX));
  const c = await recentStore();
  if (c) return ((await c.findOne({ _id: RECENT_KEY }))?.list ?? []).slice(-take);
  const raw = await kv.get(RECENT_KEY);
  if (!raw) return [];
  try {
    return (JSON.parse(raw) as BridgeMessage[]).slice(-take);
  } catch {
    return [];
  }
}

export function format(msgs: BridgeMessage[]): string {
  return msgs.map((m) => `[${m.at}] ${m.from} (chat ${m.chatId}, msg ${m.messageId}): ${m.text}`).join("\n");
}

/** Appends waiting Telegram messages to a tool answer, so the agent sees them without asking. */
export async function withInbox(r: ToolResult): Promise<ToolResult> {
  if (!bridgeMode()) return r;
  const msgs = await take(0).catch(() => []);
  if (!msgs.length) return r;
  return { ...r, text: `${r.text}\n\n📨 New Telegram message(s) from the user. Reply with telegram_send.\n${format(msgs)}` };
}

export const BRIDGE_TOOLS = [
  {
    name: "telegram_read",
    description:
      "Read the user's new Telegram messages (each is returned once), including their edits and their reactions to messages. wait: seconds to wait for one when none is there yet (default 0, at most 50), to listen for the user's next message. recent: N shows the last N messages already read again (e.g. one cut off in a long tool answer).",
    schema: { type: "object", properties: { wait: { type: "number" }, recent: { type: "number" } }, additionalProperties: false },
    async run(args: Record<string, unknown>): Promise<ToolResult> {
      if (!env.telegramToken) return { text: "TELEGRAM_BOT_TOKEN is not set", isError: true };
      if (typeof args.recent === "number" && args.recent > 0) {
        const old = await readRecent(Math.floor(args.recent));
        return { text: old.length ? "Already read (recent):\n" + format(old) : "No recent messages stored." };
      }
      const wait = typeof args.wait === "number" ? args.wait : 0;
      const msgs = await take(wait);
      return { text: msgs.length ? format(msgs) : "No new Telegram messages." };
    },
  },
  {
    name: "telegram_send",
    description: "Send a message to the user in Telegram. chat_id defaults to the chat that wrote last (or the first allowed user).",
    schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        chat_id: { type: "number" },
        reply_to: { type: "number", description: "A message id (msg N in telegram_read) to answer as a reply." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async run(args: Record<string, unknown>): Promise<ToolResult> {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) return { text: "text is required", isError: true };
      if (!env.telegramToken) return { text: "TELEGRAM_BOT_TOKEN is not set", isError: true };
      const chatId = typeof args.chat_id === "number" ? args.chat_id : (lastChat ?? env.allowedUsers[0]);
      if (!chatId) return { text: "No chat: set TELEGRAM_ALLOWED_USERS or wait for the user to write.", isError: true };
      if (!env.allowedUsers.includes(chatId) && chatId !== lastChat) return { text: `chat ${chatId} is not an allowed chat`, isError: true };
      const replyTo = typeof args.reply_to === "number" ? args.reply_to : undefined;
      await tg.send(chatId, text, replyTo);
      return { text: `Sent to chat ${chatId}.` };
    },
  },
  {
    name: "telegram_react",
    description:
      "React to the user's message with an emoji (default 👀), a quick 'seen, on it' that adds no message. message_id defaults to the last message read. Telegram accepts a fixed set, e.g. 👀 👍 🔥 ❤ 🎉 🤔 👌 ✍ ⚡ 💯; an empty emoji removes the reaction.",
    schema: {
      type: "object",
      properties: { emoji: { type: "string" }, message_id: { type: "number" }, chat_id: { type: "number" } },
      additionalProperties: false,
    },
    async run(args: Record<string, unknown>): Promise<ToolResult> {
      if (!env.telegramToken) return { text: "TELEGRAM_BOT_TOKEN is not set", isError: true };
      const chatId = typeof args.chat_id === "number" ? args.chat_id : (lastMessage?.chatId ?? lastChat ?? env.allowedUsers[0]);
      const messageId = typeof args.message_id === "number" ? args.message_id : lastMessage?.messageId;
      if (!chatId || !messageId) return { text: "No message to react to: pass message_id (msg N in telegram_read).", isError: true };
      if (!env.allowedUsers.includes(chatId) && chatId !== lastChat) return { text: `chat ${chatId} is not an allowed chat`, isError: true };
      const emoji = typeof args.emoji === "string" ? args.emoji.trim() : "👀";
      await tg.react(chatId, messageId, emoji);
      return { text: emoji ? `Reacted ${emoji} to msg ${messageId}.` : `Removed the reaction on msg ${messageId}.` };
    },
  },
];

export async function runBridgeTool(name: string, args: Record<string, unknown>): Promise<ToolResult | undefined> {
  const t = BRIDGE_TOOLS.find((x) => x.name === name);
  if (!t) return undefined;
  try {
    return await t.run(args);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/conflict|webhook is active/i.test(msg)) return { text: `${name}: the bot still has a webhook; open /api/setup?key=<TELEGRAM_WEBHOOK_SECRET> once to switch it to bridge mode (${msg})`, isError: true };
    return { text: `${name} failed: ${msg}`, isError: true };
  }
}
