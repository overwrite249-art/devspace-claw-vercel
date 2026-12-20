// POST /api/telegram: the bot's webhook. It answers Telegram at once and
// works on the message after the response (waitUntil), so Telegram never
// retries a slow answer.
import { waitUntil } from "@vercel/functions";
import { bridgeMode, withFile } from "../lib/bridge.js";
import { enqueue, processChat, requestStop, reset, status } from "../lib/agent.js";
import { liveDeps, originOf } from "../lib/deps.js";
import { env } from "../lib/env.js";
import { kv, persistent } from "../lib/kv.js";
import * as tg from "../lib/telegram.js";

const ok = () => new Response("ok");

export async function POST(req: Request): Promise<Response> {
  if (!env.webhookSecret || req.headers.get("x-telegram-bot-api-secret-token") !== env.webhookSecret) {
    return new Response("forbidden", { status: 403 });
  }
  if (bridgeMode()) {
    // Bridge mode reads Telegram with getUpdates. A webhook left over from claw
    // mode would swallow the messages: drop it, and refuse this update so
    // Telegram keeps it for getUpdates.
    await tg.deleteWebhook().catch(() => {});
    return new Response("bridge mode: messages are read with getUpdates", { status: 503 });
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

