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
import * as agents from "./agents.js";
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
  "Hi! I'm the Telegram line of your agent. What you write here reaches the main AI agent connected to this bot over MCP (Claude, ChatGPT, Cursor...), and it answers here when it's running.\n\n/agents lists the connected agents, «name, text» writes to one of them, /main <name> picks the main one, /watch on|off shows or hides what they tell each other. /status shows the bridge, /id your user id.";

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
    case "agents":
      await tg.send(chatId, await agents.describe());
      return true;
    case "main": {
      const want = text.replace(/^\/main(@\w+)?/i, "").trim();
      if (!want) {
        await tg.send(chatId, await agents.describe());
        return true;
      }
      const found = await agents.setMain(want);
      await tg.send(chatId, found ? "The main agent is now " + found + ": your messages go to it." : "No agent called " + want + ". /agents shows who has connected.");
      if (found) await agents.deliver(found, { from: "user", text: "[You are the main agent now: the user's Telegram messages come to you.]", at: new Date().toISOString() });
      return true;
    }
    case "watch": {
      const on = !/off|0|no|ні/i.test(text);
      await agents.setWatching(on);
      await tg.send(chatId, on ? "You'll see what the agents tell each other." : "Agent-to-agent messages are hidden now. /watch on shows them again.");
      return true;
    }
    case "forget": {
      const name = text.replace(/^\/forget(@\w+)?/i, "").trim();
      await tg.send(chatId, name && (await agents.forget(name)) ? "Forgot " + name + "." : "Usage: /forget <name> (see /agents).");
      return true;
    }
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
    // "fable, ..." / "@fable ..." to a sub-agent goes to that agent (it answers in Telegram, signed).
    const to = await agents.addressed(text).catch(() => undefined);
    if (to && to[1] && !(await agents.isMain(to[0]))) {
      const at = new Date((m.date ?? Date.now() / 1000) * 1000).toISOString();
      await agents.deliver(to[0], { from: "user", text: (await withFile(m, to[1])) || to[1], at, chatId: m.chat.id, messageId: m.message_id });
      continue;
    }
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
export async function withInbox(r: ToolResult, agent = agents.DEFAULT_AGENT): Promise<ToolResult> {
  if (!bridgeMode()) return r;
  // The main agent gets the user's Telegram messages; every agent gets its own inbox (agent_send).
  const main = await agents.isMain(agent).catch(() => true);
  const msgs = main ? await take(0).catch(() => []) : [];
  const mine = await agents.drain(agent).catch(() => []);
  let text = r.text;
  if (msgs.length) text += `\n\n📨 New Telegram message(s) from the user. Reply with telegram_send.\n${format(msgs)}`;
  if (mine.length) text += `\n\n📨 New message(s) for you (${agent}). Answer the user with telegram_send, another agent with agent_send.\n${agents.formatAgentMessages(mine)}`;
  return { ...r, text };
}

/** Polls an agent's inbox for up to waitSeconds (sub-agents don't read Telegram itself). */
async function waitInbox(agent: string, waitSeconds: number): Promise<agents.AgentMessage[]> {
  const until = Date.now() + Math.min(Math.max(waitSeconds, 0), 50) * 1000;
  for (;;) {
    const got = await agents.drain(agent);
    if (got.length || Date.now() >= until) return got;
    await new Promise((ok) => setTimeout(ok, 4000));
  }
}

export const BRIDGE_TOOLS = [
  {
    name: "telegram_read",
    description:
      "Read the user's new Telegram messages (each is returned once), including their edits and their reactions to messages. wait: seconds to wait for one when none is there yet (default 0, at most 50), to listen for the user's next message. recent: N shows the last N messages already read again (e.g. one cut off in a long tool answer).",
    schema: { type: "object", properties: { wait: { type: "number" }, recent: { type: "number" } }, additionalProperties: false },
    async run(args: Record<string, unknown>, agent: string = agents.DEFAULT_AGENT): Promise<ToolResult> {
      if (!env.telegramToken) return { text: "TELEGRAM_BOT_TOKEN is not set", isError: true };
      if (typeof args.recent === "number" && args.recent > 0) {
        const old = await readRecent(Math.floor(args.recent));
        return { text: old.length ? "Already read (recent):\n" + format(old) : "No recent messages stored." };
      }
      const wait = typeof args.wait === "number" ? args.wait : 0;
      await agents.touch(agent).catch(() => {});
      if (!(await agents.isMain(agent))) {
        // Sub-agents listen by default (wait 50 unless told otherwise), so they stay on the line.
        const mine = await waitInbox(agent, typeof args.wait === "number" ? wait : 50);
        return { text: mine.length ? agents.formatAgentMessages(mine) : `No new messages for ${agent} yet. You are a sub-agent: tasks come from the main agent (agent_send), and the user may write to you by name. Don't end your turn: call telegram_read with wait: 50 again right away.` };
      }
      let mine = await agents.drain(agent);
      const msgs = mine.length ? await take(0) : await take(wait);
      if (!mine.length) mine = await agents.drain(agent);
      const parts = [msgs.length ? format(msgs) : "", mine.length ? agents.formatAgentMessages(mine) : ""].filter(Boolean);
      return { text: parts.length ? parts.join("\n") : "No new Telegram messages." };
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
    async run(args: Record<string, unknown>, agent: string = agents.DEFAULT_AGENT): Promise<ToolResult> {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) return { text: "text is required", isError: true };
      if (!env.telegramToken) return { text: "TELEGRAM_BOT_TOKEN is not set", isError: true };
      const main = await agents.isMain(agent).catch(() => true);
      const chatId = typeof args.chat_id === "number" ? args.chat_id : (lastChat ?? env.allowedUsers[0]);
      if (!chatId) return { text: "No chat: set TELEGRAM_ALLOWED_USERS or wait for the user to write.", isError: true };
      if (!env.allowedUsers.includes(chatId) && chatId !== lastChat) return { text: `chat ${chatId} is not an allowed chat`, isError: true };
      const replyTo = typeof args.reply_to === "number" ? args.reply_to : undefined;
      // Sub-agents sign what they send, so the user knows who is talking.
      await tg.send(chatId, main ? text : `[${agent}] ${text}`, replyTo);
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
    async run(args: Record<string, unknown>, agent: string = agents.DEFAULT_AGENT): Promise<ToolResult> {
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
  {
    name: "agent_send",
    description:
      "Send a message to another agent on this bot (they get it from telegram_read or on their next tool answer; the user sees it in Telegram too). The main agent hands out work: to is a sub-agent's name or \"all\". A sub-agent can only report to the main agent (to: \"main\").",
    schema: { type: "object", properties: { to: { type: "string" }, text: { type: "string" } }, required: ["to", "text"], additionalProperties: false },
    async run(args: Record<string, unknown>, agent: string = agents.DEFAULT_AGENT): Promise<ToolResult> {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      const to = typeof args.to === "string" ? args.to.trim() : "";
      if (!text || !to) return { text: "to and text are required", isError: true };
      const reg = await agents.touch(agent);
      const main = !reg.main || reg.main.toLowerCase() === agent.toLowerCase();
      // Only the main agent talks to sub-agents; they answer it.
      if (!main && to.toLowerCase() !== "main" && (!reg.main || to.toLowerCase() !== reg.main.toLowerCase()))
        return { text: `You are a sub-agent: you can only write to the main agent (to: "main").`, isError: true };
      let targets: string[];
      if (to.toLowerCase() === "all") targets = Object.keys(reg.agents).filter((n) => n.toLowerCase() !== agent.toLowerCase());
      else if (to.toLowerCase() === "main") targets = reg.main ? [reg.main] : [];
      else {
        const found = await agents.findAgent(to);
        targets = found ? [found] : [];
      }
      if (!targets.length) return { text: `No agent "${to}". agents_list shows who has connected.`, isError: true };
      const at = new Date().toISOString();
      for (const t of targets) await agents.deliver(t, { from: agent, text, at });
      // The user sees what the agents tell each other (unless /watch off).
      const owner = env.allowedUsers[0];
      if (owner && env.telegramToken && (await agents.watching())) {
        const shown = text.length > 1500 ? text.slice(0, 1499) + "…" : text;
        await tg.send(owner, `💬 ${agent} → ${targets.join(", ")}: ${shown}`).catch(() => {});
      }
      return { text: `Sent to ${targets.join(", ")}.` };
    },
  },
  {
    name: "agents_list",
    description: "The agents connected to this bot, which one is main (gets the user's messages) and who you are.",
    schema: { type: "object", properties: {}, additionalProperties: false },
    async run(_args: Record<string, unknown>, agent: string = agents.DEFAULT_AGENT): Promise<ToolResult> {
      await agents.touch(agent);
      const role = (await agents.isMain(agent)) ? " (main)" : " (sub-agent)";
      return { text: "You are " + agent + role + ".\n" + (await agents.describe()) };
    },
  },
];

export async function runBridgeTool(name: string, args: Record<string, unknown>, agent: string = agents.DEFAULT_AGENT): Promise<ToolResult | undefined> {
  const t = BRIDGE_TOOLS.find((x) => x.name === name);
  if (!t) return undefined;
  try {
    return await t.run(args, agent);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/conflict|webhook is active/i.test(msg)) return { text: `${name}: the bot still has a webhook; open /api/setup?key=<TELEGRAM_WEBHOOK_SECRET> once to switch it to bridge mode (${msg})`, isError: true };
    return { text: `${name} failed: ${msg}`, isError: true };
  }
}
