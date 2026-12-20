// POST /api/telegram: the bot's webhook. It answers Telegram at once and
// works on the message after the response (waitUntil), so Telegram never
// retries a slow answer.
import { waitUntil } from "@vercel/functions";
import { bridgeMode, clear, receive } from "../lib/bridge.js";
import { enqueue, processChat, requestStop, reset, status } from "../lib/agent.js";
import { liveDeps, originOf } from "../lib/deps.js";
import { env } from "../lib/env.js";
import { kv, persistent } from "../lib/kv.js";
import { HOME, vercelBox } from "../lib/sandbox.js";
import * as tg from "../lib/telegram.js";

const ok = () => new Response("ok");

export async function POST(req: Request): Promise<Response> {
  if (!env.webhookSecret || req.headers.get("x-telegram-bot-api-secret-token") !== env.webhookSecret) {
    return new Response("forbidden", { status: 403 });
  }
  const update = (await req.json()) as tg.TgUpdate;
  if (!(await kv.claim(`upd:${update.update_id}`, "1", 86400))) return ok(); // a retry
  const m = update.message;
  if (!m?.from || m.from.is_bot) return ok();
  const chatId = m.chat.id;

  if (!env.allowedUsers.includes(m.from.id)) {
    if (await kv.claim(`refused:${m.from.id}`, "1", 3600)) {
      await tg.send(chatId, `This bot is private. Your Telegram user id is ${m.from.id}.\n\nIf this is your bot, add it to TELEGRAM_ALLOWED_USERS in the Vercel project and redeploy.`);
    }
    return ok();
  }

  const text = (m.text ?? m.caption ?? "").trim();
  const command = /^\/([a-z]+)(@\w+)?\b/i.exec(text)?.[1]?.toLowerCase();
  if (bridgeMode()) return bridge(req, m, chatId, text, command);
  switch (command) {
    case "start":
    case "help":
      await tg.send(chatId, "Hi! I'm your agent. I work in my own Linux sandbox (files, shell, git, Node, Python) and answer here.\n\n/new starts over, /stop stops the work in progress, /status shows what I'm doing, /id your user id.");
      return ok();
    case "id":
      await tg.send(chatId, `Your Telegram user id is ${m.from.id}; this chat is ${chatId}.`);
      return ok();
    case "new":
      await reset(chatId);
      await tg.send(chatId, "New conversation: I forgot the earlier one (the sandbox's files stay).");
      return ok();
    case "stop":
      await tg.send(chatId, (await requestStop(chatId)) ? "Stopping after the current step." : "Nothing is running.");
      return ok();
    case "status": {
      const s = await status(chatId);
      const tools = env.toolsMcpUrl ? `tools from ${new URL(env.toolsMcpUrl).host}` : `sandbox "${env.sandboxName}"`;
      const store = persistent() ? "Redis" : "memory (add Upstash Redis to keep it)";
      await tg.send(chatId, `${s.busy ? "Working" : "Idle"}; ${s.turns} turns kept in ${store}.\nModel: ${env.provider} ${env.model}\nTools: ${tools}`);
      return ok();
    }
  }

  const deps = liveDeps(originOf(req));
  waitUntil(
    (async () => {
      const body = await withFile(m, text);
      if (!body) return;
      await enqueue(chatId, body);
      await processChat(chatId, deps);
    })().catch((e) => tg.send(chatId, "⚠️ " + (e instanceof Error ? e.message : String(e))).catch(() => {})),
  );
  return ok();
}

/** The message text, plus a note about the file it carried (saved to the sandbox's inbox). */
async function withFile(m: tg.TgMessage, text: string): Promise<string> {
  const notes: string[] = [];
  const file = m.document ?? (m.photo?.length ? { file_id: m.photo[m.photo.length - 1].file_id, file_name: `photo-${m.message_id}.jpg` } : undefined);
  if (file) {
    try {
      const { data, path } = await tg.download(file.file_id);
      const name = (file.file_name || path.split("/").pop() || `file-${m.message_id}`).replace(/[^\w.\-]+/g, "_");
      const target = `${HOME}/inbox/${name}`;
      await vercelBox().writeFile(target, data);
      notes.push(`[The user sent a file, saved as ${target} (${data.length} bytes).]`);
    } catch (e) {
      notes.push(`[The user sent a file that could not be saved: ${e instanceof Error ? e.message : e}]`);
    }
  }
  return [text, ...notes].filter(Boolean).join("\n");
}

/** Bridge mode: no model here; the message waits for the agent connected to /api/mcp. */
async function bridge(req: Request, m: tg.TgMessage, chatId: number, text: string, command: string | undefined): Promise<Response> {
  switch (command) {
    case "start":
    case "help":
      await tg.send(chatId, "Hi! I'm the Telegram line of your agent. What you write here reaches the AI agent connected to this bot over MCP (Claude, ChatGPT, Cursor...), and it answers here.\n\n/new clears messages it hasn't read yet, /status shows the bridge, /id your user id.");
      return ok();
    case "id":
      await tg.send(chatId, `Your Telegram user id is ${m.from!.id}; this chat is ${chatId}.`);
      return ok();
    case "new":
    case "stop":
      await clear();
      await tg.send(chatId, "Cleared the messages your agent hadn't read yet.");
      return ok();
    case "status": {
      const store = persistent() ? "Redis" : "memory: add Upstash Redis, or messages won't reach your agent";
      await tg.send(chatId, `Bridge mode: your MCP agent is the brain (${originOf(req)}/api/mcp).\nInbox: ${store}.`);
      return ok();
    }
  }
  waitUntil(
    (async () => {
      const body = await withFile(m, text);
      if (!body) return;
      const from = m.from!.username ? "@" + m.from!.username : m.from!.first_name || String(m.from!.id);
      await receive({ chatId, from, text: body, at: new Date().toISOString() });
      await tg.typing(chatId);
    })().catch((e) => tg.send(chatId, "⚠️ " + (e instanceof Error ? e.message : String(e))).catch(() => {})),
  );
  return ok();
}
