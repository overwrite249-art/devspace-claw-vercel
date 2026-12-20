// Bridge mode: no model of its own. The agent connected to /api/mcp (Claude,
// ChatGPT, Cursor...) is the brain; this deployment is its Telegram line and
// its sandbox. Telegram itself keeps the messages: the bot has no webhook in
// this mode, and /api/mcp fetches them with getUpdates, so nothing else (no
// Redis) is needed. They ride on the agent's next tool answer, or it asks for
// them with telegram_read; it answers with telegram_send.
import { env } from "./env.js";
import { HOME, vercelBox } from "./sandbox.js";
import * as tg from "./telegram.js";
import type { ToolResult } from "./tools.js";

export interface BridgeMessage {
  chatId: number;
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

/** The message text, plus a note about the file it carried (saved to the sandbox's inbox). */
export async function withFile(m: tg.TgMessage, text: string, save = (p: string, d: Uint8Array) => vercelBox().writeFile(p, d)): Promise<string> {
  const notes: string[] = [];
  const file = m.document ?? (m.photo?.length ? { file_id: m.photo[m.photo.length - 1].file_id, file_name: `photo-${m.message_id}.jpg` } : undefined);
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
  return [text, ...notes].filter(Boolean).join("\n");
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
export async function take(waitSeconds = 0): Promise<BridgeMessage[]> {
  if (!env.telegramToken) return [];
  const updates = await tg.getUpdates(undefined, Math.min(Math.max(Math.floor(waitSeconds), 0), 50));
  if (!updates.length) return [];
  // Confirm them, so Telegram doesn't hand them out again.
  await tg.getUpdates(updates[updates.length - 1].update_id + 1, 0).catch(() => {});
  const out: BridgeMessage[] = [];
  for (const u of updates) {
    const m = u.message;
    if (!m?.from || m.from.is_bot) continue;
    if (!env.allowedUsers.includes(m.from.id)) {
      await tg.send(m.chat.id, `This bot is private. Your Telegram user id is ${m.from.id}.`).catch(() => {});
      continue;
    }
    const text = (m.text ?? m.caption ?? "").trim();
    if (await command(m, text).catch(() => false)) continue;
    const body = await withFile(m, text);
    if (!body) continue;
    const from = m.from.username ? "@" + m.from.username : m.from.first_name || String(m.from.id);
    lastChat = m.chat.id;
    out.push({ chatId: m.chat.id, from, text: body, at: new Date(((m as { date?: number }).date ?? Date.now() / 1000) * 1000).toISOString() });
  }
  if (out.length) await tg.typing(out[out.length - 1].chatId);
  return out;
}

export function format(msgs: BridgeMessage[]): string {
  return msgs.map((m) => `[${m.at}] ${m.from} (chat ${m.chatId}): ${m.text}`).join("\n");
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
      "Read the user's new Telegram messages (each is returned once). wait: seconds to wait for one when none is there yet (default 0, at most 50), to listen for the user's next message.",
    schema: { type: "object", properties: { wait: { type: "number" } }, additionalProperties: false },
    async run(args: Record<string, unknown>): Promise<ToolResult> {
      if (!env.telegramToken) return { text: "TELEGRAM_BOT_TOKEN is not set", isError: true };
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
      properties: { text: { type: "string" }, chat_id: { type: "number" } },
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
      await tg.send(chatId, text);
      return { text: `Sent to chat ${chatId}.` };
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
