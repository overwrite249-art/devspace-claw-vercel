// Bridge mode: no model of its own. Telegram messages wait in an inbox and
// reach whatever agent is connected to /api/mcp (Claude, ChatGPT, Cursor...):
// they ride on its next tool answer, or it asks for them with telegram_read.
// It answers with telegram_send. The agent you connect is the brain; this
// deployment is only its phone line and its sandbox.
import { env } from "./env.js";
import { kv } from "./kv.js";
import * as tg from "./telegram.js";
import type { ToolResult } from "./tools.js";

const INBOX = "bridge:inbox";
const LAST_CHAT = "bridge:chat";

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

export async function receive(msg: BridgeMessage): Promise<void> {
  await kv.push(INBOX, JSON.stringify(msg));
  await kv.set(LAST_CHAT, String(msg.chatId), 30 * 86400);
}

/** Takes every waiting message. */
export async function take(): Promise<BridgeMessage[]> {
  const raw = await kv.drain(INBOX);
  return raw.flatMap((r) => {
    try {
      return [JSON.parse(r) as BridgeMessage];
    } catch {
      return [];
    }
  });
}

export async function clear(): Promise<void> {
  await kv.del(INBOX);
}

export function format(msgs: BridgeMessage[]): string {
  return msgs.map((m) => `[${m.at}] ${m.from} (chat ${m.chatId}): ${m.text}`).join("\n");
}

/** Appends waiting Telegram messages to a tool answer, so the agent sees them without asking. */
export async function withInbox(r: ToolResult): Promise<ToolResult> {
  const msgs = await take().catch(() => []);
  if (!msgs.length) return r;
  return { ...r, text: `${r.text}\n\n📨 New Telegram message(s) from the user. Reply with telegram_send.\n${format(msgs)}` };
}

async function defaultChat(): Promise<number | undefined> {
  const last = Number(await kv.get(LAST_CHAT));
  if (Number.isSafeInteger(last) && last !== 0) return last;
  return env.allowedUsers[0];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const BRIDGE_TOOLS = [
  {
    name: "telegram_read",
    description:
      "Read the user's new Telegram messages (each is returned once). wait: seconds to wait for one when none is there yet (default 0, at most 50), to listen for the user's next message.",
    schema: { type: "object", properties: { wait: { type: "number" } }, additionalProperties: false },
    async run(args: Record<string, unknown>, opts: { pollMs?: number } = {}): Promise<ToolResult> {
      const wait = Math.min(Math.max(typeof args.wait === "number" ? args.wait : 0, 0), 50);
      const until = Date.now() + wait * 1000;
      while (true) {
        const msgs = await take();
        if (msgs.length) return { text: format(msgs) };
        if (Date.now() >= until) return { text: "No new Telegram messages." };
        await sleep(opts.pollMs ?? 1500);
      }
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
      const chatId = typeof args.chat_id === "number" ? args.chat_id : await defaultChat();
      if (!chatId) return { text: "No chat yet: the user has to message the bot first (or set TELEGRAM_ALLOWED_USERS).", isError: true };
      if (!env.allowedUsers.includes(chatId) && chatId !== Number(await kv.get(LAST_CHAT))) {
        return { text: `chat ${chatId} is not an allowed chat`, isError: true };
      }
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
    return { text: `${name} failed: ${e instanceof Error ? e.message : String(e)}`, isError: true };
  }
}
